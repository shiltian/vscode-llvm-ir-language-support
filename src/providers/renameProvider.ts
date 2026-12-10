import * as vscode from 'vscode';
import {
    getReferencesForSymbol,
    getSymbolAndParsedDocument,
    getSymbolKey,
    ParsedDocument,
    resolveSymbol,
    SymbolDefinition,
    SymbolKind,
} from '../llvmIrParser';

/**
 * Get the prefix for a symbol kind
 */
function getSymbolPrefix(kind: SymbolKind, name: string): string {
    switch (kind) {
        case SymbolKind.LocalValue:
        case SymbolKind.NamedType:
            return '%';
        case SymbolKind.GlobalValue:
        case SymbolKind.Function:
            return '@';
        case SymbolKind.Metadata:
            return '!';
        case SymbolKind.AttributeGroup:
            return '#';
        case SymbolKind.Comdat:
            return '$';
        case SymbolKind.Label:
            // Labels don't have a prefix in their definition
            return '';
        default:
            return '';
    }
}

/**
 * Extract the name without prefix
 */
function getNameWithoutPrefix(name: string): string {
    const withoutPrefix = name.startsWith('%') || name.startsWith('@') || name.startsWith('!') ||
        name.startsWith('#') || name.startsWith('$')
        ? name.substring(1)
        : name;

    if (withoutPrefix.startsWith('"') && withoutPrefix.endsWith('"')) {
        return withoutPrefix.substring(1, withoutPrefix.length - 1);
    }

    return withoutPrefix;
}

/**
 * Calculate the range for just the name part (excluding prefix)
 */
function getNameOnlyRange(range: vscode.Range, fullName: string): vscode.Range {
    const prefix = fullName.match(/^[%@!#$]/)?.[0] || '';
    const startsWithQuote = fullName.substring(prefix.length).startsWith('"');
    const endsWithQuote = fullName.endsWith('"');
    const startOffset = prefix.length + (startsWithQuote ? 1 : 0);
    const endOffset = endsWithQuote ? 1 : 0;

    if (startOffset || endOffset) {
        return new vscode.Range(
            range.start.line,
            range.start.character + startOffset,
            range.end.line,
            range.end.character - endOffset
        );
    }
    return range;
}

function isQuotedIdentifier(name: string): boolean {
    const withoutPrefix = name.startsWith('%') || name.startsWith('@') || name.startsWith('$')
        ? name.substring(1)
        : name;
    return withoutPrefix.startsWith('"') && withoutPrefix.endsWith('"');
}

/**
 * A global with a bare comdat is in the comdat of the same name, so renaming the global
 * renames the comdat and its other uses too.
 */
function getImplicitComdatLocations(
    parsed: ParsedDocument,
    globalName: string,
    newName: string
): { range: vscode.Range; fullName: string }[] {
    const comdat = '$' + globalName.substring(1);
    const references = parsed.referencesByKey.get(getSymbolKey(SymbolKind.Comdat, comdat)) ?? [];
    if (!references.some(ref => ref.implicit)) {
        return [];
    }

    const newComdat = '$' + (isQuotedIdentifier(globalName) ? `"${newName}"` : newName);
    if (newComdat !== comdat && parsed.definitions.has(getSymbolKey(SymbolKind.Comdat, newComdat))) {
        throw new Error(`Comdat ${newComdat} already exists`);
    }

    const locations = references
        .filter(ref => !ref.implicit)
        .map(ref => ({ range: ref.range, fullName: ref.name }));
    const definition = parsed.definitions.get(getSymbolKey(SymbolKind.Comdat, comdat));
    if (definition) {
        locations.push({ range: definition.selectionRange, fullName: definition.name });
    }
    return locations;
}

/**
 * Reject a new name that another symbol in the same namespace already has. Locals and
 * labels share one per function, and globals and functions share one. A quoted name is
 * the same as the unquoted one.
 */
function validateNameIsFree(
    parsed: ParsedDocument,
    kind: SymbolKind,
    newName: string,
    definition: SymbolDefinition | undefined,
    functionName: string | undefined
): void {
    const keys: string[] = [];
    for (const name of [newName, `"${newName}"`]) {
        switch (kind) {
            case SymbolKind.LocalValue:
            case SymbolKind.Label:
                keys.push(
                    getSymbolKey(SymbolKind.LocalValue, `%${name}`, functionName),
                    getSymbolKey(SymbolKind.Label, name, functionName)
                );
                break;
            case SymbolKind.GlobalValue:
            case SymbolKind.Function:
                keys.push(getSymbolKey(SymbolKind.GlobalValue, `@${name}`), getSymbolKey(SymbolKind.Function, `@${name}`));
                break;
            default:
                keys.push(getSymbolKey(kind, getSymbolPrefix(kind, name) + name));
        }
    }

    for (const key of keys) {
        const existing = parsed.definitions.get(key);
        if (existing && existing !== definition) {
            throw new Error(`${existing.name} already exists`);
        }
    }
}

function validateNewName(kind: SymbolKind, oldName: string, newName: string): void {
    if (newName.length === 0) {
        throw new Error('New name cannot be empty');
    }

    if (/^[%@!#$]/.test(newName)) {
        throw new Error('Enter the name without the LLVM IR prefix');
    }

    if (isQuotedIdentifier(oldName)) {
        if (newName.includes('"')) {
            throw new Error('Quoted LLVM IR names cannot contain double quotes');
        }
        return;
    }

    const isNumber = /^[0-9]+$/.test(newName);
    switch (kind) {
        case SymbolKind.Metadata:
            if (!/^(?:[-a-zA-Z$._\\][-a-zA-Z$._0-9\\]*|[0-9]+)$/.test(newName)) {
                throw new Error('Invalid metadata name');
            }
            // Numbered metadata are nodes, while named metadata are lists of nodes that
            // nothing can refer to.
            if (isNumber !== /^![0-9]/.test(oldName)) {
                throw new Error(isNumber
                    ? 'Named metadata can only be renamed to another name'
                    : 'Numbered metadata can only be renamed to another number');
            }
            return;
        case SymbolKind.AttributeGroup:
            if (!isNumber) {
                throw new Error('Attribute group names must be numeric');
            }
            return;
        default:
            if (!/^(?:[-a-zA-Z$._][-a-zA-Z$._0-9]*|[0-9]+)$/.test(newName)) {
                throw new Error('Invalid LLVM IR name');
            }
            // Numbered values must come in increasing order and comdats cannot be
            // numbered. Types can take any number.
            if (isNumber && kind !== SymbolKind.NamedType) {
                throw new Error('Only types, metadata and attribute groups can be renamed to a number');
            }
    }
}

/**
 * A local or label that loses its number passes it on to the unnamed values after it,
 * whose uses would then refer to something else.
 */
function validateNumberingIsKept(
    parsed: ParsedDocument,
    kind: SymbolKind,
    oldName: string,
    functionName: string | undefined
): void {
    if ((kind !== SymbolKind.LocalValue && kind !== SymbolKind.Label) || !functionName) {
        return;
    }
    const number = kind === SymbolKind.LocalValue ? oldName.substring(1) : oldName;
    if (!/^[0-9]+$/.test(number)) {
        return;
    }

    for (let next = Number(number) + 1; ; next++) {
        const name = String(next);
        const following = parsed.definitions.get(getSymbolKey(SymbolKind.LocalValue, `%${name}`, functionName)) ??
            parsed.definitions.get(getSymbolKey(SymbolKind.Label, name, functionName));
        if (!following?.implicit) {
            return;
        }
        if (parsed.referencesByKey.get(getSymbolKey(SymbolKind.LocalValue, `%${name}`, functionName))?.length) {
            throw new Error(`Renaming this value would renumber the unnamed value %${name}, which is used`);
        }
    }
}

export class LLVMIRRenameProvider implements vscode.RenameProvider {
    /**
     * Prepare rename - validates if rename is possible and returns the range/text
     */
    prepareRename(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.Range | { range: vscode.Range; placeholder: string }> {
        const result = getSymbolAndParsedDocument(document, position, token);
        if (token.isCancellationRequested) {
            return null;
        }
        if (!result) {
            throw new Error('Cannot rename this element');
        }

        const { symbol, parsed } = result;

        // Resolve the symbol to get the actual definition
        const { definition, actualKind } = resolveSymbol(parsed, symbol);

        // Check if we can rename this symbol
        if (!definition && actualKind !== SymbolKind.Label) {
            throw new Error('Cannot find symbol definition');
        }
        if (definition?.implicit) {
            throw new Error('Cannot rename an implicitly numbered value');
        }

        // Get the name without prefix for the placeholder
        const nameWithoutPrefix = getNameWithoutPrefix(symbol.name);

        // Return the range covering just the name part (excluding prefix)
        const nameOnlyRange = getNameOnlyRange(symbol.range, symbol.name);

        return {
            range: nameOnlyRange,
            placeholder: nameWithoutPrefix,
        };
    }

    /**
     * Provide rename edits
     */
    provideRenameEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        newName: string,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.WorkspaceEdit> {
        const result = getSymbolAndParsedDocument(document, position, token);
        if (!result) {
            return null;
        }

        const { symbol, parsed } = result;
        const workspaceEdit = new vscode.WorkspaceEdit();
        const edits: vscode.TextEdit[] = [];

        // Resolve the symbol to find the actual definition and kind
        const resolved = resolveSymbol(parsed, symbol);
        const { definition, actualKind } = resolved;
        if (definition?.implicit) {
            throw new Error('Cannot rename an implicitly numbered value');
        }
        const functionName = definition?.functionName ?? symbol.functionName;
        validateNewName(actualKind, definition?.name || symbol.name, newName);
        validateNameIsFree(parsed, actualKind, newName, definition, functionName);
        validateNumberingIsKept(parsed, actualKind, definition?.name || symbol.name, functionName);

        // Collect all locations that need to be renamed
        const locationsToRename: { range: vscode.Range; fullName: string }[] = [];
        const oldName = definition?.name || symbol.name;
        if (actualKind === SymbolKind.GlobalValue || actualKind === SymbolKind.Function) {
            locationsToRename.push(...getImplicitComdatLocations(parsed, oldName, newName));
        }

        // Add the definition location if it exists
        if (definition) {
            locationsToRename.push({
                range: definition.selectionRange,
                fullName: definition.name,
            });
        }

        for (const ref of getReferencesForSymbol(parsed, symbol, resolved)) {
            if (token.isCancellationRequested) {
                return null;
            }
            if (definition && ref.range.isEqual(definition.selectionRange)) {
                continue;
            }
            if (ref.implicit) {
                // The comdat no longer has the global's name, so it has to be spelled out.
                const comdat = isQuotedIdentifier(oldName) ? `$"${newName}"` : `$${newName}`;
                edits.push(vscode.TextEdit.replace(ref.range, `comdat(${comdat})`));
                continue;
            }
            locationsToRename.push({
                range: ref.range,
                fullName: ref.name,
            });
        }

        // Create text edits for all locations
        for (const location of locationsToRename) {
            // Calculate the range for just the name part (after the prefix)
            const nameOnlyRange = getNameOnlyRange(location.range, location.fullName);
            edits.push(vscode.TextEdit.replace(nameOnlyRange, newName));
        }

        // Remove duplicate edits (same range)
        const uniqueEdits = this.deduplicateEdits(edits);

        workspaceEdit.set(document.uri, uniqueEdits);
        return workspaceEdit;
    }

    /**
     * Remove duplicate edits that have the same range
     */
    private deduplicateEdits(edits: vscode.TextEdit[]): vscode.TextEdit[] {
        const seen = new Set<string>();
        return edits.filter(edit => {
            const key = `${edit.range.start.line}:${edit.range.start.character}-${edit.range.end.line}:${edit.range.end.character}`;
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        });
    }
}

