import * as vscode from 'vscode';

/**
 * Types of symbols in LLVM IR
 */
export enum SymbolKind {
    LocalValue,      // %name, %0
    GlobalValue,     // @name, @0
    Label,           // labelname:
    NamedType,       // %struct.Name = type
    Metadata,        // !name, !0
    AttributeGroup,  // #0
    Function,        // define/declare @name
    Comdat,          // $name
}

/**
 * A symbol definition in LLVM IR
 */
export interface SymbolDefinition {
    name: string;
    kind: SymbolKind;
    range: vscode.Range;
    selectionRange: vscode.Range;
    detail?: string;
    // For local values and labels, the function they belong to
    functionName?: string;
    // For functions, store the range of the entire function body
    functionRange?: vscode.Range;
    // For unnamed parameters and entry blocks, which are numbered implicitly
    implicit?: boolean;
}

/**
 * A reference to a symbol
 */
export interface SymbolReference {
    name: string;
    kind: SymbolKind;
    range: vscode.Range;
    // For local values and labels, the function they belong to
    functionName?: string;
    // For a bare comdat keyword, which names the comdat of the global it is on
    implicit?: boolean;
}

/**
 * Symbol information at a cursor position.
 */
export interface SymbolAtPosition {
    name: string;
    kind: SymbolKind;
    range: vscode.Range;
    functionName?: string;
}

/**
 * Information about a function's scope
 */
interface FunctionScope {
    name: string;
    startLine: number;
    endLine: number;
    // The line with the brace that opens the body, or -1 if there is none yet
    bodyStartLine: number;
}

/**
 * The locals and labels of a function, and their uses by name. Labels are used as
 * `%label` locals.
 */
interface FunctionSymbols {
    definitions: Map<string, SymbolDefinition>;
    references: Map<string, SymbolReference[]>;
}

/**
 * What lookups in a version of a document start from. Only where the functions are and
 * what is defined outside them is parsed up front, which is cheap even for huge modules.
 * The symbols of a function and the uses of other symbols are found when they are first
 * looked up.
 */
export interface ParsedDocument {
    lines: string[];
    functionScopes: FunctionScope[];
    // Named types, which are all defined outside functions
    typeNames: Set<string>;
    // Functions and what is defined outside them, except numbered metadata, of which
    // debug info has hundreds of thousands
    moduleDefinitions: Map<string, SymbolDefinition>;
    functionSymbols: Map<string, FunctionSymbols>;
    moduleReferences: Map<string, readonly SymbolReference[]>;
    numberedMetadata: Map<string, SymbolDefinition | null>;
    // The lines that contain blockaddress, which can use the labels of any function
    blockAddressLines: number[] | null;
}

/**
 * Result of resolving a cursor symbol to its canonical definition kind.
 */
export interface ResolvedSymbol {
    definition?: SymbolDefinition;
    actualName: string;
    actualKind: SymbolKind;
}

/**
 * Parsed documents, least recently used first. A parse holds all the lines of its
 * document, so only a few are kept.
 */
export const MAX_CACHED_DOCUMENTS = 4;
const documentCache = new Map<string, { version: number; parsed: ParsedDocument }>();

// Lookups are only kept for the most recent symbols, since the symbols of a large
// function or the uses of a common symbol can take megabytes.
const MAX_CACHED_FUNCTIONS = 16;
const MAX_CACHED_REFERENCES = 16;
const MAX_CACHED_METADATA = 256;

const LOCAL_NAME_PATTERN = '%(?:[-a-zA-Z$._][-a-zA-Z$._0-9]*|"[^"]+"|[0-9]+)';
const GLOBAL_NAME_PATTERN = '@(?:[-a-zA-Z$._][-a-zA-Z$._0-9]*|"[^"]+"|[0-9]+)';
const LABEL_NAME_PATTERN = '(?:[-a-zA-Z$._][-a-zA-Z$._0-9]*|[0-9]+|"[^"]+")';
const METADATA_NAME_PATTERN = '!(?:[-a-zA-Z$._\\\\][-a-zA-Z$._0-9\\\\]*|[0-9]+)';
const ATTRIBUTE_GROUP_PATTERN = '#[0-9]+';
const COMDAT_NAME_PATTERN = '\\$(?:[-a-zA-Z$._][-a-zA-Z$._0-9]*|"[^"]+")';

// Definition patterns, matched against a whole line.
const TYPE_DEFINITION_REGEX = new RegExp(`^\\s*(${LOCAL_NAME_PATTERN})\\s*=\\s*type\\b`);
const GLOBAL_DEFINITION_REGEX = new RegExp(`^\\s*(${GLOBAL_NAME_PATTERN})\\s*=`);
const ALIAS_DEFINITION_REGEX = new RegExp(`^\\s*(${GLOBAL_NAME_PATTERN})\\s*=.*\\balias\\b`);
const IFUNC_DEFINITION_REGEX = new RegExp(`^\\s*(${GLOBAL_NAME_PATTERN})\\s*=.*\\bifunc\\b`);
const FUNCTION_DEFINITION_REGEX = new RegExp(`^\\s*define\\s+.*?(${GLOBAL_NAME_PATTERN})\\s*\\(`);
const FUNCTION_DECLARATION_REGEX = new RegExp(`^\\s*declare\\s+.*?(${GLOBAL_NAME_PATTERN})\\s*\\(`);
const LOCAL_DEFINITION_REGEX = new RegExp(`^\\s*(${LOCAL_NAME_PATTERN})\\s*=`);
const LABEL_DEFINITION_REGEX = new RegExp(`^(\\s*)(${LABEL_NAME_PATTERN}):\\s*(;.*)?$`);
const LABEL_PREFIX_REGEX = new RegExp(`^(\\s*)(${LABEL_NAME_PATTERN}):`);
const METADATA_DEFINITION_REGEX = new RegExp(`^\\s*(${METADATA_NAME_PATTERN})\\s*=`);
const ATTRIBUTE_GROUP_DEFINITION_REGEX = new RegExp(`^\\s*attributes\\s+(${ATTRIBUTE_GROUP_PATTERN})\\s*=`);
const COMDAT_DEFINITION_REGEX = new RegExp(`^\\s*(${COMDAT_NAME_PATTERN})\\s*=\\s*comdat\\b`);
const MODULE_KEYWORD_REGEX =
    /^\s*(?:attributes\s+#|declare\s|module\s+asm\b|source_filename\s*=|target\s+(?:datalayout|triple)\b)/;

// Token patterns. These are global regexes with shared lastIndex state: reset it
// before every scan and never nest two scans that use the same instance.
const GLOBAL_TOKEN_REGEX = new RegExp(GLOBAL_NAME_PATTERN, 'g');
const LOCAL_TOKEN_REGEX = new RegExp(LOCAL_NAME_PATTERN, 'g');
const PARAMETER_NAME_REGEX = new RegExp(LOCAL_NAME_PATTERN, 'g');
const METADATA_TOKEN_REGEX = new RegExp(`${METADATA_NAME_PATTERN}(?![-a-zA-Z$._0-9\\\\])`, 'g');
const NUMBERED_METADATA_TOKEN_REGEX = /![0-9]+(?![-a-zA-Z$._0-9\\])/g;
const ATTRIBUTE_GROUP_TOKEN_REGEX = new RegExp(ATTRIBUTE_GROUP_PATTERN, 'g');
const COMDAT_TOKEN_REGEX = new RegExp(COMDAT_NAME_PATTERN, 'g');
const COMDAT_REFERENCE_REGEX = new RegExp(`comdat\\s*\\((${COMDAT_NAME_PATTERN})\\)`, 'g');
const IMPLICIT_COMDAT_REGEX = /(?<![-a-zA-Z$._0-9@%!#\\])comdat(?![-a-zA-Z$._0-9])(?!\s*\()/;
const BLOCKADDRESS_REGEX = new RegExp(
    `\\bblockaddress\\s*\\(\\s*(${GLOBAL_NAME_PATTERN})\\s*,\\s*(${LOCAL_NAME_PATTERN})`,
    'g'
);

/**
 * Get the symbol key for lookups (combines kind, name, and optionally function scope)
 */
export function getSymbolKey(kind: SymbolKind, name: string, functionName?: string): string {
    if (functionName && (kind === SymbolKind.LocalValue || kind === SymbolKind.Label)) {
        return `${kind}:${functionName}:${name}`;
    }
    return `${kind}:${name}`;
}

function createParsedDocument(lines: string[]): ParsedDocument {
    return {
        lines,
        functionScopes: [],
        typeNames: new Set<string>(),
        moduleDefinitions: new Map<string, SymbolDefinition>(),
        functionSymbols: new Map<string, FunctionSymbols>(),
        moduleReferences: new Map<string, readonly SymbolReference[]>(),
        numberedMetadata: new Map<string, SymbolDefinition | null>(),
        blockAddressLines: null,
    };
}

/**
 * Look up a value in a cache that keeps the `limit` most recently used ones.
 */
function getCached<T>(cache: Map<string, T>, key: string, limit: number, compute: () => T): T {
    const cached = cache.get(key);
    if (cached !== undefined) {
        cache.delete(key);
        cache.set(key, cached);
        return cached;
    }

    const value = compute();
    cache.set(key, value);
    if (cache.size > limit) {
        cache.delete(cache.keys().next().value!);
    }
    return value;
}

function addReference(references: Map<string, SymbolReference[]>, reference: SymbolReference): void {
    const refs = references.get(reference.name);
    if (refs) {
        refs.push(reference);
    } else {
        references.set(reference.name, [reference]);
    }
}

/**
 * The function that a line is in. Functions are in order and do not overlap.
 */
function getScopeAtLine(functionScopes: FunctionScope[], line: number): FunctionScope | undefined {
    let low = 0;
    let high = functionScopes.length - 1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        const scope = functionScopes[middle];
        if (line < scope.startLine) {
            high = middle - 1;
        } else if (line > scope.endLine) {
            low = middle + 1;
        } else {
            return scope;
        }
    }
    return undefined;
}

const CHAR_CARRIAGE_RETURN = 13;
const CHAR_EXCLAMATION = 33;
const CHAR_QUOTE = 34;
const CHAR_HASH = 35;
const CHAR_DOLLAR = 36;
const CHAR_PERCENT = 37;
const CHAR_OPEN_PAREN = 40;
const CHAR_CLOSE_PAREN = 41;
const CHAR_STAR = 42;
const CHAR_COMMA = 44;
const CHAR_SEMICOLON = 59;
const CHAR_LESS_THAN = 60;
const CHAR_EQUALS = 61;
const CHAR_GREATER_THAN = 62;
const CHAR_AT = 64;
const CHAR_LOWER_A = 97;
const CHAR_LOWER_D = 100;
const CHAR_LOWER_M = 109;
const CHAR_LOWER_S = 115;
const CHAR_LOWER_T = 116;
const CHAR_OPEN_BRACE = 123;
const CHAR_CLOSE_BRACE = 125;

/** Same character set as `\s` and `String.prototype.trim`. */
function isWhitespace(char: number): boolean {
    if (char === 32 || (char >= 9 && char <= 13)) {
        return true;
    }
    return char >= 0xa0 && (
        char === 0xa0 || char === 0x1680 || (char >= 0x2000 && char <= 0x200a) ||
        char === 0x2028 || char === 0x2029 || char === 0x202f || char === 0x205f ||
        char === 0x3000 || char === 0xfeff
    );
}

/**
 * VS Code never includes line breaks in a line, but other `TextDocument`
 * implementations may leave the `\r` of a CRLF line ending in place.
 */
function getLineText(document: vscode.TextDocument, line: number): string {
    const text = document.lineAt(line).text;
    return text.charCodeAt(text.length - 1) === CHAR_CARRIAGE_RETURN ? text.substring(0, text.length - 1) : text;
}

function firstNonWhitespace(line: string, start = 0): number {
    for (let i = start; i < line.length; i++) {
        if (!isWhitespace(line.charCodeAt(i))) {
            return i;
        }
    }
    return -1;
}

function isDigit(char: number): boolean {
    return char >= 48 && char <= 57;
}

function isNameChar(char: number): boolean {
    return isDigit(char) || (char >= 65 && char <= 90) || (char >= 97 && char <= 122) ||
        char === 36 || char === 45 || char === 46 || char === 95;
}

/** Keywords that are directly followed by a type. */
const TYPE_PRECEDING_KEYWORDS = new Set([
    'alloca', 'atomic', 'getelementptr', 'inbounds', 'landingpad', 'load', 'nusw', 'nuw', 'phi', 'volatile', 'x',
]);
const VALUE_KEYWORD_REGEX = /^(?:zeroinitializer|undef|poison|null|none|true|false|c")/;

/**
 * Whether the `%name` token at `start..end` of `code` sits where LLVM IR expects a
 * type rather than a value. Only needed when the name alone is not conclusive.
 */
function isTypePosition(code: string, start: number, end: number): boolean {
    const next = firstNonWhitespace(code, end);
    const nextChar = next < 0 ? 0 : code.charCodeAt(next);
    // A type is followed by its value, or by `*` when it is pointed to.
    if (nextChar === CHAR_STAR || nextChar === CHAR_PERCENT || nextChar === CHAR_AT ||
        nextChar === CHAR_OPEN_BRACE || VALUE_KEYWORD_REGEX.test(code.substring(next, next + 15))) {
        return true;
    }

    let previous = start - 1;
    while (previous >= 0 && isWhitespace(code.charCodeAt(previous))) {
        previous--;
    }
    if (previous < 0) {
        return false;
    }
    const previousChar = code.charCodeAt(previous);
    // Call arguments, attribute arguments such as byval(...), struct and vector types.
    if (previousChar === CHAR_OPEN_PAREN || previousChar === CHAR_OPEN_BRACE || previousChar === CHAR_LESS_THAN) {
        return true;
    }
    // The last element of a struct type: { i32, %T }.
    if (previousChar === CHAR_COMMA) {
        return nextChar === CHAR_CLOSE_BRACE || nextChar === CHAR_GREATER_THAN;
    }
    if (!isNameChar(previousChar)) {
        return false;
    }
    let wordStart = previous;
    while (wordStart > 0 && isNameChar(code.charCodeAt(wordStart - 1))) {
        wordStart--;
    }
    const beforeWord = wordStart > 0 ? code.charCodeAt(wordStart - 1) : 0;
    if (beforeWord === CHAR_PERCENT || beforeWord === CHAR_AT || beforeWord === CHAR_EXCLAMATION ||
        beforeWord === CHAR_HASH || beforeWord === CHAR_DOLLAR || beforeWord === CHAR_QUOTE) {
        return false;
    }
    return TYPE_PRECEDING_KEYWORDS.has(code.substring(wordStart, previous + 1));
}

function isLocalName(definitions: Map<string, SymbolDefinition>, name: string, functionName: string): boolean {
    return definitions.has(getSymbolKey(SymbolKind.LocalValue, name, functionName)) ||
        definitions.has(getSymbolKey(SymbolKind.Label, name.substring(1), functionName));
}

/**
 * Whether a `%name` token refers to a named type rather than a local value. Types and
 * values have separate namespaces, so `%0` can be both a numbered type and a local.
 */
function isTypeReference(
    parsed: ParsedDocument,
    name: string,
    functionName: string | undefined,
    code: string,
    start: number,
    end: number
): boolean {
    if (!functionName) {
        return true;
    }
    // Every named type is defined in the module, so any other name is a local.
    if (!parsed.typeNames.has(name)) {
        return false;
    }
    return isTypePosition(code, start, end) ||
        !isLocalName(getFunctionSymbols(parsed, functionName).definitions, name, functionName);
}

/**
 * Index of the quote that closes the string opening at `start`, or the last index of
 * the line if the string is unterminated.
 */
function findStringEnd(line: string, start: number): number {
    let i = start + 1;
    for (;;) {
        const quote = line.indexOf('"', i);
        if (quote < 0) {
            return line.length - 1;
        }
        const backslash = line.indexOf('\\', i);
        if (backslash < 0 || backslash > quote) {
            return quote;
        }
        i = backslash + 2;
    }
}

/**
 * The code before any comment, with string literals blanked out. Quoted names (a sigil
 * followed by a quote) keep their quotes so that they still match as tokens, but what
 * is inside is blanked out too, so take their text from the line with `tokenText`.
 */
function getReferenceCode(line: string): string {
    let quote = line.indexOf('"');
    let semicolon = line.indexOf(';');
    if (quote < 0 || (semicolon >= 0 && semicolon < quote)) {
        return semicolon < 0 ? line : line.substring(0, semicolon);
    }

    let code = '';
    let copied = 0;
    for (;;) {
        const end = findStringEnd(line, quote);
        const sigil = quote > 0 ? line.charCodeAt(quote - 1) : 0;
        if (sigil === CHAR_AT || sigil === CHAR_PERCENT || sigil === CHAR_DOLLAR) {
            const closingQuote = Math.max(end, quote + 1);
            code += line.substring(copied, quote + 1) + ' '.repeat(closingQuote - quote - 1);
            copied = closingQuote;
        } else {
            code += line.substring(copied, quote) + ' '.repeat(end - quote + 1);
            copied = end + 1;
        }

        quote = line.indexOf('"', end + 1);
        if (semicolon >= 0 && semicolon <= end) {
            semicolon = line.indexOf(';', end + 1);
        }
        if (semicolon >= 0 && (quote < 0 || semicolon < quote)) {
            return code + line.substring(copied, semicolon);
        }
        if (quote < 0) {
            return copied === 0 ? line : code + line.substring(copied);
        }
    }
}

/**
 * The text of a token found at `start` in the reference code of `line`.
 */
function tokenText(line: string, token: string, start: number): string {
    return token.charCodeAt(1) === CHAR_QUOTE ? line.substring(start, start + token.length) : token;
}

/**
 * Whether a line can only appear outside functions.
 */
function isModuleLevelLine(line: string, first: number): boolean {
    switch (line.charCodeAt(first)) {
        case CHAR_AT:
            return GLOBAL_DEFINITION_REGEX.test(line);
        case CHAR_EXCLAMATION:
            return METADATA_DEFINITION_REGEX.test(line);
        case CHAR_DOLLAR:
            return COMDAT_DEFINITION_REGEX.test(line);
        case CHAR_PERCENT:
            return line.includes('type', first) && TYPE_DEFINITION_REGEX.test(line);
        case CHAR_LOWER_A:
        case CHAR_LOWER_D:
        case CHAR_LOWER_M:
        case CHAR_LOWER_S:
        case CHAR_LOWER_T:
            return MODULE_KEYWORD_REGEX.test(line);
        default:
            return false;
    }
}

function countBracesOutsideStringsAndComments(line: string): number {
    if (line.indexOf('{') < 0 && line.indexOf('}') < 0) {
        return 0;
    }

    let delta = 0;
    for (let i = 0; i < line.length; i++) {
        const char = line.charCodeAt(i);
        if (char === CHAR_QUOTE) {
            i = findStringEnd(line, i);
        } else if (char === CHAR_SEMICOLON) {
            break;
        } else if (char === CHAR_OPEN_BRACE) {
            delta++;
        } else if (char === CHAR_CLOSE_BRACE) {
            delta--;
        }
    }
    return delta;
}

/**
 * Parse where the functions of a document are and what is defined outside them.
 */
export function parseDocument(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken
): ParsedDocument {
    const cacheKey = document.uri.toString();
    const cached = documentCache.get(cacheKey);
    if (cached && cached.version === document.version) {
        documentCache.delete(cacheKey);
        documentCache.set(cacheKey, cached);
        return cached.parsed;
    }

    const lines: string[] = new Array(document.lineCount);
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        lines[lineNum] = getLineText(document, lineNum);
    }
    const parsed = createParsedDocument(lines);
    const { functionScopes, typeNames, moduleDefinitions } = parsed;

    // First pass: find all function boundaries. A function that is never closed, which
    // is normal while typing, ends where the next function or module-level line starts.
    let currentFunction: string | null = null;
    let functionStartLine = -1;
    let braceDepth = 0;
    let bodyStartLine = -1;
    const closeFunction = (endLine: number) => {
        functionScopes.push({ name: currentFunction as string, startLine: functionStartLine, endLine, bodyStartLine });
        currentFunction = null;
    };

    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        if (token?.isCancellationRequested) {
            return createParsedDocument([]);
        }

        const line = lines[lineNum];
        const first = firstNonWhitespace(line);

        // Skip empty lines and comments for function detection
        if (first < 0 || line.charCodeAt(first) === CHAR_SEMICOLON) {
            continue;
        }

        // Function definition start: define ... @name(...) ... {
        const funcMatch = line.charCodeAt(first) === CHAR_LOWER_D ? FUNCTION_DEFINITION_REGEX.exec(line) : null;
        if (funcMatch) {
            if (currentFunction !== null) {
                closeFunction(lineNum - 1);
            }
            currentFunction = funcMatch[1];
            functionStartLine = lineNum;
            braceDepth = 0;
            bodyStartLine = -1;
        } else if (currentFunction !== null && isModuleLevelLine(line, first)) {
            closeFunction(lineNum - 1);
        }

        if (currentFunction === null && line.charCodeAt(first) === CHAR_PERCENT) {
            const typeMatch = TYPE_DEFINITION_REGEX.exec(line);
            if (typeMatch) {
                typeNames.add(typeMatch[1]);
            }
        }

        // Track braces for function body. The header can span several lines and contain
        // struct types, so the body starts once a line ends inside braces.
        if (currentFunction !== null) {
            braceDepth += countBracesOutsideStringsAndComments(line);
            if (braceDepth > 0) {
                if (bodyStartLine < 0) {
                    bodyStartLine = lineNum;
                }
            } else if (bodyStartLine >= 0) {
                closeFunction(lineNum);
            }
        }
    }
    if (currentFunction !== null) {
        closeFunction(lines.length - 1);
    }

    // Second pass: the functions and what is defined outside them.
    let scopeIndex = 0;
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        if (token?.isCancellationRequested) {
            return createParsedDocument([]);
        }

        const line = lines[lineNum];
        const scope = functionScopes[scopeIndex];
        if (scope && scope.startLine === lineNum) {
            defineFunction(lines, FUNCTION_DEFINITION_REGEX.exec(line)!, scope, moduleDefinitions);
            lineNum = scope.endLine;
            scopeIndex++;
            continue;
        }

        const first = firstNonWhitespace(line);
        if (first >= 0 && line.charCodeAt(first) !== CHAR_SEMICOLON) {
            parseModuleDefinition(line, lineNum, first, moduleDefinitions);
        }
    }

    documentCache.delete(cacheKey);
    documentCache.set(cacheKey, { version: document.version, parsed });
    if (documentCache.size > MAX_CACHED_DOCUMENTS) {
        documentCache.delete(documentCache.keys().next().value!);
    }
    return parsed;
}

/**
 * Parse a definition outside functions.
 */
function parseModuleDefinition(
    line: string,
    lineNum: number,
    first: number,
    definitions: Map<string, SymbolDefinition>
): void {
    let match: RegExpExecArray | null;

    switch (line.charCodeAt(first)) {
        case CHAR_PERCENT:
            // Named type definition: %typename = type ...
            if ((match = TYPE_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.NamedType, match[1], line, lineNum, line.trim());
            }
            return;

        case CHAR_AT:
            // Global variable definition: @name = ...
            if ((match = GLOBAL_DEFINITION_REGEX.exec(line)) && !line.includes(' alias ') && !line.includes(' ifunc ')) {
                addLineDefinition(definitions, SymbolKind.GlobalValue, match[1], line, lineNum, line.trim());
            }

            // Alias definition: @name = ... alias ...
            if ((match = ALIAS_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.GlobalValue, match[1], line, lineNum, 'alias: ' + line.trim());
            }

            // IFUNC definition: @name = ... ifunc ...
            if ((match = IFUNC_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.GlobalValue, match[1], line, lineNum, 'ifunc: ' + line.trim());
            }
            return;

        case CHAR_EXCLAMATION:
            // Metadata definition: !name = ... Numbered ones are looked up when needed.
            if (!isDigit(line.charCodeAt(first + 1)) && (match = METADATA_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.Metadata, match[1], line, lineNum, line.trim());
            }
            return;

        case CHAR_LOWER_D:
            if (line.startsWith('declare', first) && (match = FUNCTION_DECLARATION_REGEX.exec(line))) {
                const def = addLineDefinition(definitions, SymbolKind.Function, match[1], line, lineNum, line.trim());
                definitions.set(getSymbolKey(SymbolKind.GlobalValue, def.name), def);
            }
            return;

        case CHAR_LOWER_A:
            // Attribute group definition: attributes #0 = { ... }
            if (line.startsWith('attributes', first) && (match = ATTRIBUTE_GROUP_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.AttributeGroup, match[1], line, lineNum, line.trim());
            }
            return;

        case CHAR_DOLLAR:
            // Comdat definition: $name = comdat ...
            if ((match = COMDAT_DEFINITION_REGEX.exec(line))) {
                addLineDefinition(definitions, SymbolKind.Comdat, match[1], line, lineNum, line.trim());
            }
            return;
    }
}

/**
 * Parse the definition of a local or label on a line of a function after the first.
 * Anything else that can be defined ends the function.
 */
function parseLocalDefinition(
    line: string,
    lineNum: number,
    first: number,
    definitions: Map<string, SymbolDefinition>,
    functionName: string
): void {
    let match: RegExpExecArray | null;
    if (line.charCodeAt(first) === CHAR_PERCENT) {
        // Local value definition: %name = ...
        if ((match = LOCAL_DEFINITION_REGEX.exec(line))) {
            addLineDefinition(definitions, SymbolKind.LocalValue, match[1], line, lineNum, line.trim(), functionName);
        }
        return;
    }

    // Label definition: labelname:
    if ((match = LABEL_DEFINITION_REGEX.exec(line))) {
        const indent = match[1].length;
        const name = match[2];
        definitions.set(getSymbolKey(SymbolKind.Label, name, functionName), {
            name,
            kind: SymbolKind.Label,
            range: new vscode.Range(lineNum, 0, lineNum, line.length),
            selectionRange: new vscode.Range(lineNum, indent, lineNum, indent + name.length),
            detail: `label ${name}`,
            functionName,
        });
    }
}

function createLineDefinition(
    kind: SymbolKind,
    name: string,
    line: string,
    lineNum: number,
    detail: string,
    functionName?: string
): SymbolDefinition {
    const startCol = line.indexOf(name);
    return {
        name,
        kind,
        range: new vscode.Range(lineNum, 0, lineNum, line.length),
        selectionRange: new vscode.Range(lineNum, startCol, lineNum, startCol + name.length),
        detail,
        functionName,
    };
}

function addLineDefinition(
    definitions: Map<string, SymbolDefinition>,
    kind: SymbolKind,
    name: string,
    line: string,
    lineNum: number,
    detail: string,
    functionName?: string
): SymbolDefinition {
    const def = createLineDefinition(kind, name, line, lineNum, detail, functionName);
    definitions.set(getSymbolKey(kind, name, functionName), def);
    return def;
}

/**
 * Define a function, which is a global too.
 */
function defineFunction(
    lines: string[],
    match: RegExpExecArray,
    scope: FunctionScope,
    definitions: Map<string, SymbolDefinition>
): void {
    const lineNum = scope.startLine;
    const line = lines[lineNum];
    const name = match[1];
    const startCol = line.indexOf(name);
    const funcEnd = lines[scope.endLine].length;

    const def: SymbolDefinition = {
        name,
        kind: SymbolKind.Function,
        range: new vscode.Range(lineNum, 0, scope.endLine, funcEnd),
        selectionRange: new vscode.Range(lineNum, startCol, lineNum, startCol + name.length),
        detail: line.trim(),
        functionRange: new vscode.Range(lineNum, 0, scope.endLine, funcEnd),
    };
    definitions.set(getSymbolKey(SymbolKind.Function, name), def);
    // Also add as GlobalValue for references
    definitions.set(getSymbolKey(SymbolKind.GlobalValue, name), def);
}

/**
 * Define the parameters of a function and, if they are numbered after them, its
 * unnamed entry block.
 */
function defineParameters(lines: string[], scope: FunctionScope, definitions: Map<string, SymbolDefinition>): void {
    const match = FUNCTION_DEFINITION_REGEX.exec(lines[scope.startLine])!;
    // The header can continue on the lines up to the one that opens the body.
    const lastHeaderLine = scope.bodyStartLine >= 0 ? scope.bodyStartLine : scope.endLine;
    const nextNumber = parseParameters(
        lines, scope.startLine, match[0].length - 1, lastHeaderLine, definitions, scope.name
    );
    if (nextNumber !== null) {
        defineImplicitEntryBlock(lines, scope, nextNumber, definitions);
    }
}

/**
 * Define the parameters of a function as locals. Returns the number that the next
 * unnamed value takes, or null if the parameter list is not closed.
 */
function parseParameters(
    lines: string[],
    lineNum: number,
    openParen: number,
    lastLine: number,
    definitions: Map<string, SymbolDefinition>,
    functionName: string
): number | null {
    const list = getParameterList(lines, lineNum, openParen, lastLine);
    if (!list) {
        return null;
    }

    let nextNumber = 0;
    for (const parameter of splitTopLevelParameters(list.text.substring(openParen + 1, list.end))) {
        const first = firstNonWhitespace(parameter.text);
        if (first < 0 || parameter.text.startsWith('...', first)) {
            continue;
        }

        const match = getParameterNameMatch(parameter.text, first);
        const start = openParen + 1 + parameter.start + (match ? match.index : first);
        let lineIndex = list.lineStarts.length - 1;
        while (list.lineStarts[lineIndex] > start) {
            lineIndex--;
        }
        const paramLine = lineNum + lineIndex;
        const line = lines[paramLine];
        const character = start - list.lineStarts[lineIndex];

        let name: string;
        let end: number;
        if (match) {
            name = tokenText(line, match[0], character);
            end = character + name.length;
            if (isDigit(name.charCodeAt(1))) {
                nextNumber = Number(name.substring(1)) + 1;
            }
        } else {
            name = `%${nextNumber++}`;
            end = Math.min(character + parameter.text.trimEnd().length - first, line.length);
        }

        const def: SymbolDefinition = {
            name,
            kind: SymbolKind.LocalValue,
            range: new vscode.Range(paramLine, 0, paramLine, line.length),
            selectionRange: new vscode.Range(paramLine, character, paramLine, end),
            detail: `parameter ${name}`,
            functionName,
        };
        if (!match) {
            def.implicit = true;
        }
        definitions.set(getSymbolKey(SymbolKind.LocalValue, name, functionName), def);
    }
    return nextNumber;
}

/**
 * The code of the lines from `lineNum` to the one where the parameter list that opens
 * at `openParen` closes, joined by line breaks, and where it closes.
 */
function getParameterList(
    lines: string[],
    lineNum: number,
    openParen: number,
    lastLine: number
): { text: string; end: number; lineStarts: number[] } | null {
    let text = '';
    const lineStarts: number[] = [];
    let depth = 0;
    for (let i = lineNum; i <= lastLine; i++) {
        if (i > lineNum) {
            text += '\n';
        }
        lineStarts.push(text.length);
        const code = getReferenceCode(lines[i]);
        for (let j = i === lineNum ? openParen : 0; j < code.length; j++) {
            const char = code.charCodeAt(j);
            if (char === CHAR_OPEN_PAREN) {
                depth++;
            } else if (char === CHAR_CLOSE_PAREN && --depth === 0) {
                return { text: text + code, end: text.length + j, lineStarts };
            }
        }
        text += code;
    }
    return null;
}

/**
 * Define the entry block of a function body that does not start with a label. It is
 * numbered like an unnamed value, after the parameters.
 */
function defineImplicitEntryBlock(
    lines: string[],
    scope: FunctionScope,
    number: number,
    definitions: Map<string, SymbolDefinition>
): void {
    for (let lineNum = scope.bodyStartLine; lineNum >= 0 && lineNum <= scope.endLine; lineNum++) {
        const line = lines[lineNum];
        const code = getReferenceCode(line);
        const from = lineNum === scope.bodyStartLine ? code.lastIndexOf('{') + 1 : 0;
        const first = firstNonWhitespace(code, from);
        if (first < 0) {
            continue;
        }
        if (code.charCodeAt(first) === CHAR_CLOSE_BRACE || LABEL_PREFIX_REGEX.test(line.substring(from))) {
            return;
        }

        const name = String(number);
        definitions.set(getSymbolKey(SymbolKind.Label, name, scope.name), {
            name,
            kind: SymbolKind.Label,
            range: new vscode.Range(lineNum, 0, lineNum, line.length),
            selectionRange: new vscode.Range(lineNum, first, lineNum, first),
            detail: `entry block %${name}`,
            functionName: scope.name,
            implicit: true,
        });
        return;
    }
}

function splitTopLevelParameters(paramsStr: string): { text: string; start: number }[] {
    const parameters: { text: string; start: number }[] = [];
    let start = 0;
    let parenDepth = 0;
    let braceDepth = 0;
    let bracketDepth = 0;
    let angleDepth = 0;
    let inString = false;

    for (let i = 0; i < paramsStr.length; i++) {
        const char = paramsStr[i];

        if (inString) {
            if (char === '\\') {
                i++;
            } else if (char === '"') {
                inString = false;
            }
            continue;
        }

        if (char === '"') {
            inString = true;
        } else if (char === '(') {
            parenDepth++;
        } else if (char === ')') {
            parenDepth = Math.max(0, parenDepth - 1);
        } else if (char === '{') {
            braceDepth++;
        } else if (char === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (char === '[') {
            bracketDepth++;
        } else if (char === ']') {
            bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (char === '<') {
            angleDepth++;
        } else if (char === '>') {
            angleDepth = Math.max(0, angleDepth - 1);
        } else if (
            char === ',' &&
            parenDepth === 0 &&
            braceDepth === 0 &&
            bracketDepth === 0 &&
            angleDepth === 0
        ) {
            parameters.push({ text: paramsStr.substring(start, i), start });
            start = i + 1;
        }
    }

    parameters.push({ text: paramsStr.substring(start), start });
    return parameters;
}

function getParameterNameMatch(parameter: string, first: number): RegExpExecArray | null {
    const regex = PARAMETER_NAME_REGEX;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastMatch: RegExpExecArray | null = null;

    while ((match = regex.exec(parameter)) !== null) {
        lastMatch = match;
    }

    // A parameter is a type, then attributes, then an optional name, so a name is the
    // last token but never the first.
    if (!lastMatch || lastMatch.index === first ||
        firstNonWhitespace(parameter, lastMatch.index + lastMatch[0].length) >= 0) {
        return null;
    }
    return lastMatch;
}

function getFunctionSymbols(parsed: ParsedDocument, functionName: string): FunctionSymbols {
    return getCached(parsed.functionSymbols, functionName, MAX_CACHED_FUNCTIONS, () =>
        parseFunctionSymbols(parsed, functionName)
    );
}

/**
 * Parse the locals and labels of a function and their uses. Functions with the same name
 * share them. The labels can also be used in a blockaddress anywhere else.
 */
function parseFunctionSymbols(parsed: ParsedDocument, functionName: string): FunctionSymbols {
    const { lines, typeNames } = parsed;
    const definitions = new Map<string, SymbolDefinition>();
    const references = new Map<string, SymbolReference[]>();
    const typeOrLocalReferences: SymbolReference[] = [];
    const blockAddressLines = getBlockAddressLines(parsed);
    let blockAddressIndex = 0;
    const parseBlockAddressesBefore = (endLine: number) => {
        for (; blockAddressIndex < blockAddressLines.length && blockAddressLines[blockAddressIndex] < endLine;
            blockAddressIndex++) {
            const lineNum = blockAddressLines[blockAddressIndex];
            const line = lines[lineNum];
            for (const label of getBlockAddressLabels(getReferenceCode(line), line, lineNum) ?? []) {
                if (label.functionName === functionName) {
                    addReference(references, label);
                }
            }
        }
    };

    for (const scope of parsed.functionScopes) {
        if (scope.name !== functionName) {
            continue;
        }
        parseBlockAddressesBefore(scope.startLine);

        for (let lineNum = scope.startLine; lineNum <= scope.endLine; lineNum++) {
            const line = lines[lineNum];
            const first = firstNonWhitespace(line);
            if (first < 0 || line.charCodeAt(first) === CHAR_SEMICOLON) {
                continue;
            }
            if (lineNum === scope.startLine) {
                defineParameters(lines, scope, definitions);
            } else {
                parseLocalDefinition(line, lineNum, first, definitions, functionName);
            }
            parseLocalReferences(line, lineNum, functionName, typeNames, references, typeOrLocalReferences);
        }

        while (blockAddressIndex < blockAddressLines.length && blockAddressLines[blockAddressIndex] <= scope.endLine) {
            blockAddressIndex++;
        }
    }
    parseBlockAddressesBefore(lines.length);

    for (const reference of typeOrLocalReferences) {
        if (isLocalName(definitions, reference.name, functionName)) {
            addReference(references, reference);
        }
    }
    return { definitions, references };
}

/**
 * Find the uses of locals and labels in a line of a function. A name that is also a type
 * is a type outside a type position too, unless the function has a local of that name,
 * which can be defined after its uses, so those are collected in `typeOrLocalReferences`.
 */
function parseLocalReferences(
    line: string,
    lineNum: number,
    functionName: string,
    typeNames: Set<string>,
    references: Map<string, SymbolReference[]>,
    typeOrLocalReferences: SymbolReference[]
): void {
    const code = getReferenceCode(line);
    if (code.indexOf('%') < 0) {
        return;
    }

    const labels = getBlockAddressLabels(code, line, lineNum);
    for (const label of labels ?? []) {
        if (label.functionName === functionName) {
            addReference(references, label);
        }
    }

    const regex = LOCAL_TOKEN_REGEX;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(code)) !== null) {
        if (labels && isBlockAddressLabel(labels, match.index)) {
            continue;
        }
        const name = tokenText(line, match[0], match.index);
        const end = match.index + name.length;
        const isTypeName = typeNames.has(name);
        if (isTypeName && isTypePosition(code, match.index, end)) {
            continue;
        }

        const reference: SymbolReference = {
            name,
            kind: SymbolKind.LocalValue,
            range: new vscode.Range(lineNum, match.index, lineNum, end),
            functionName,
        };
        if (isTypeName) {
            typeOrLocalReferences.push(reference);
        } else {
            addReference(references, reference);
        }
    }
}

/**
 * The labels named by blockaddress(@function, %label) in the code of a line, which belong
 * to @function wherever they appear.
 */
function getBlockAddressLabels(code: string, line: string, lineNum: number): SymbolReference[] | null {
    if (code.indexOf('blockaddress') < 0) {
        return null;
    }

    const labels: SymbolReference[] = [];
    const regex = BLOCKADDRESS_REGEX;
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(code)) !== null) {
        const start = match.index + match[0].length - match[2].length;
        const name = tokenText(line, match[2], start);
        labels.push({
            name,
            kind: SymbolKind.LocalValue,
            range: new vscode.Range(lineNum, start, lineNum, start + name.length),
            functionName: tokenText(line, match[1], match.index + match[0].indexOf(match[1])),
        });
    }
    return labels;
}

function isBlockAddressLabel(labels: SymbolReference[], start: number): boolean {
    return labels.some(label => label.range.start.character === start);
}

function getBlockAddressLines(parsed: ParsedDocument): number[] {
    if (!parsed.blockAddressLines) {
        const blockAddressLines: number[] = [];
        const { lines } = parsed;
        for (let lineNum = 0; lineNum < lines.length; lineNum++) {
            if (lines[lineNum].includes('blockaddress')) {
                blockAddressLines.push(lineNum);
            }
        }
        parsed.blockAddressLines = blockAddressLines;
    }
    return parsed.blockAddressLines;
}

/**
 * Find the uses of a symbol that is defined outside functions. Only the lines that
 * contain its name can use it, and finding those is fast.
 */
function findModuleReferences(parsed: ParsedDocument, kind: SymbolKind, name: string): SymbolReference[] {
    switch (kind) {
        case SymbolKind.GlobalValue:
            return findTokenReferences(parsed, kind, name, GLOBAL_TOKEN_REGEX);
        case SymbolKind.NamedType:
            return findTypeReferences(parsed, name);
        case SymbolKind.Metadata:
            // Named metadata cannot be referenced, so any other !name is an attachment
            // kind such as !dbg or a node keyword such as !DILocation.
            return isDigit(name.charCodeAt(1)) ? findTokenReferences(parsed, kind, name, NUMBERED_METADATA_TOKEN_REGEX) : [];
        case SymbolKind.AttributeGroup:
            return findTokenReferences(parsed, kind, name, ATTRIBUTE_GROUP_TOKEN_REGEX);
        case SymbolKind.Comdat:
            return findComdatReferences(parsed, name);
        default:
            return [];
    }
}

function findTokenReferences(
    parsed: ParsedDocument,
    kind: SymbolKind,
    name: string,
    regex: RegExp
): SymbolReference[] {
    const references: SymbolReference[] = [];
    const { lines } = parsed;
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        if (!line.includes(name)) {
            continue;
        }

        const code = getReferenceCode(line);
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(code)) !== null) {
            if (tokenText(line, match[0], match.index) !== name) {
                continue;
            }
            // Skip a metadata definition (has = after it)
            if (kind === SymbolKind.Metadata) {
                const next = firstNonWhitespace(code, match.index + name.length);
                if (next >= 0 && code.charCodeAt(next) === CHAR_EQUALS) {
                    continue;
                }
            }
            references.push({
                name,
                kind,
                range: new vscode.Range(lineNum, match.index, lineNum, match.index + name.length),
            });
        }
    }
    return references;
}

/**
 * Find the uses of a named type. Outside functions every %name is a type, and inside them
 * a type name is a local where the function has a local of that name, unless it is in a
 * type position.
 */
function findTypeReferences(parsed: ParsedDocument, name: string): SymbolReference[] {
    const references: SymbolReference[] = [];
    const typeOrLocalReferences: SymbolReference[] = [];
    const { lines, functionScopes } = parsed;
    const isTypeName = parsed.typeNames.has(name);
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        if (!line.includes(name)) {
            continue;
        }
        const functionName = getScopeAtLine(functionScopes, lineNum)?.name;
        if (functionName && !isTypeName) {
            continue;
        }

        const code = getReferenceCode(line);
        const labels = getBlockAddressLabels(code, line, lineNum);
        const regex = LOCAL_TOKEN_REGEX;
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(code)) !== null) {
            if ((labels && isBlockAddressLabel(labels, match.index)) || tokenText(line, match[0], match.index) !== name) {
                continue;
            }
            const end = match.index + name.length;
            const range = new vscode.Range(lineNum, match.index, lineNum, end);
            if (!functionName || isTypePosition(code, match.index, end)) {
                references.push({ name, kind: SymbolKind.NamedType, range });
            } else {
                typeOrLocalReferences.push({ name, kind: SymbolKind.NamedType, range, functionName });
            }
        }
    }

    for (const { range, functionName } of typeOrLocalReferences) {
        const { definitions } = getFunctionSymbols(parsed, functionName!);
        if (!isLocalName(definitions, name, functionName!)) {
            references.push({ name, kind: SymbolKind.NamedType, range });
        }
    }
    return references;
}

/**
 * Find the uses of a comdat: comdat($name), or a bare comdat on a global or function,
 * which puts it in the comdat of the same name.
 */
function findComdatReferences(parsed: ParsedDocument, name: string): SymbolReference[] {
    const references: SymbolReference[] = [];
    const { lines } = parsed;
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        if (!line.includes('comdat')) {
            continue;
        }
        const code = getReferenceCode(line);
        if (code.indexOf('comdat') < 0) {
            continue;
        }

        const regex = COMDAT_REFERENCE_REGEX;
        regex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = regex.exec(code)) !== null) {
            const nameStart = match.index + match[0].indexOf(match[1]);
            if (tokenText(line, match[1], nameStart) === name) {
                references.push({
                    name,
                    kind: SymbolKind.Comdat,
                    range: new vscode.Range(lineNum, nameStart, lineNum, nameStart + name.length),
                });
            }
        }

        const implicit = getImplicitComdat(code, line, lineNum);
        if (implicit?.name === name) {
            references.push(implicit);
        }
    }
    return references;
}

function getImplicitComdat(code: string, line: string, lineNum: number): SymbolReference | null {
    const keyword = IMPLICIT_COMDAT_REGEX.exec(code);
    if (!keyword) {
        return null;
    }

    const first = firstNonWhitespace(code);
    const firstChar = code.charCodeAt(first);
    const definition = firstChar === CHAR_AT ? GLOBAL_DEFINITION_REGEX.exec(code)
        : firstChar === CHAR_LOWER_D ? FUNCTION_DEFINITION_REGEX.exec(code)
        : null;
    if (!definition || isDigit(definition[1].charCodeAt(1))) {
        return null;
    }
    const global = tokenText(line, definition[1], definition[0].lastIndexOf(definition[1]));
    return {
        name: '$' + global.substring(1),
        kind: SymbolKind.Comdat,
        range: new vscode.Range(lineNum, keyword.index, lineNum, keyword.index + keyword[0].length),
        implicit: true,
    };
}

/**
 * Find the definition of numbered metadata. The last one wins if there are several.
 */
function findNumberedMetadataDefinition(parsed: ParsedDocument, name: string): SymbolDefinition | null {
    const { lines } = parsed;
    for (let lineNum = lines.length - 1; lineNum >= 0; lineNum--) {
        const line = lines[lineNum];
        const first = firstNonWhitespace(line);
        if (first < 0 || line.charCodeAt(first) !== CHAR_EXCLAMATION || !line.startsWith(name, first)) {
            continue;
        }
        const match = METADATA_DEFINITION_REGEX.exec(line);
        if (match && match[1] === name) {
            return createLineDefinition(SymbolKind.Metadata, name, line, lineNum, line.trim());
        }
    }
    return null;
}

/**
 * The function named by the blockaddress whose label token starts at `start`.
 */
function getBlockAddressFunction(code: string, line: string, start: number): string | undefined {
    const keyword = code.lastIndexOf('blockaddress', start);
    if (keyword < 0) {
        return undefined;
    }

    const regex = BLOCKADDRESS_REGEX;
    regex.lastIndex = keyword;
    const match = regex.exec(code);
    if (!match || match.index + match[0].length - match[2].length !== start) {
        return undefined;
    }
    return tokenText(line, match[1], match.index + match[0].indexOf(match[1]));
}

/**
 * Get the function containing a given position
 */
export function getFunctionAtPosition(
    parsed: ParsedDocument,
    position: vscode.Position
): string | undefined {
    return getScopeAtLine(parsed.functionScopes, position.line)?.name;
}

/**
 * Get the symbol at a specific position
 */
export function getSymbolAtPosition(
    document: vscode.TextDocument,
    position: vscode.Position
): SymbolAtPosition | null {
    const symbol = getRawSymbolAtPosition(document, position);
    if (!symbol) {
        return null;
    }

    if (symbol.kind !== SymbolKind.LocalValue && symbol.kind !== SymbolKind.Label) {
        return symbol;
    }

    return scopeSymbol(document, parseDocument(document), symbol);
}

/**
 * Attach the function that a local or label belongs to, and tell named types apart from
 * locals.
 */
function scopeSymbol(
    document: vscode.TextDocument,
    parsed: ParsedDocument,
    symbol: SymbolAtPosition
): SymbolAtPosition {
    if (symbol.kind !== SymbolKind.LocalValue && symbol.kind !== SymbolKind.Label) {
        return symbol;
    }

    const { start, end } = symbol.range;
    if (symbol.kind === SymbolKind.LocalValue) {
        const line = getLineText(document, start.line);
        const code = getReferenceCode(line);
        const blockAddressFunction = getBlockAddressFunction(code, line, start.character);
        if (blockAddressFunction) {
            return { ...symbol, functionName: blockAddressFunction };
        }
        const functionName = getFunctionAtPosition(parsed, start);
        if (isTypeReference(parsed, symbol.name, functionName, code, start.character, end.character)) {
            return { ...symbol, kind: SymbolKind.NamedType };
        }
        return { ...symbol, functionName };
    }
    return { ...symbol, functionName: getFunctionAtPosition(parsed, start) };
}

/**
 * Get both the symbol and parsed document using a single parse on provider hot paths.
 */
export function getSymbolAndParsedDocument(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
): { symbol: SymbolAtPosition; parsed: ParsedDocument } | null {
    const rawSymbol = getRawSymbolAtPosition(document, position);
    if (!rawSymbol || token?.isCancellationRequested) {
        return null;
    }

    const parsed = parseDocument(document, token);
    if (token?.isCancellationRequested) {
        return null;
    }

    return { symbol: scopeSymbol(document, parsed, rawSymbol), parsed };
}

/**
 * Get the symbol token at a position without parsing the document.
 */
export function getRawSymbolAtPosition(
    document: vscode.TextDocument,
    position: vscode.Position
): SymbolAtPosition | null {
    const line = getLineText(document, position.line);
    const codePart = getReferenceCode(line);
    const col = position.character;

    // Check for global identifier
    const globalMatch = matchAtPosition(codePart, col, GLOBAL_TOKEN_REGEX);
    if (globalMatch) {
        return {
            name: tokenText(line, globalMatch.match[0], globalMatch.start),
            kind: SymbolKind.GlobalValue,
            range: new vscode.Range(position.line, globalMatch.start, position.line, globalMatch.end),
        };
    }

    // Check for local identifier or type
    const localMatch = matchAtPosition(codePart, col, LOCAL_TOKEN_REGEX);
    if (localMatch) {
        const name = tokenText(line, localMatch.match[0], localMatch.start);
        return {
            name,
            kind: SymbolKind.LocalValue,
            range: new vscode.Range(position.line, localMatch.start, position.line, localMatch.end),
        };
    }

    // Check for label (without prefix, at start of line)
    const labelDefMatch = LABEL_PREFIX_REGEX.exec(line);
    if (labelDefMatch) {
        const indent = labelDefMatch[1].length;
        const name = labelDefMatch[2];
        if (col >= indent && col <= indent + name.length) {
            return {
                name,
                kind: SymbolKind.Label,
                range: new vscode.Range(position.line, indent, position.line, indent + name.length),
            };
        }
    }

    // Check for metadata
    const metadataMatch = matchAtPosition(codePart, col, METADATA_TOKEN_REGEX);
    if (metadataMatch) {
        return {
            name: metadataMatch.match[0],
            kind: SymbolKind.Metadata,
            range: new vscode.Range(position.line, metadataMatch.start, position.line, metadataMatch.end),
        };
    }

    // Check for attribute group
    const attrMatch = matchAtPosition(codePart, col, ATTRIBUTE_GROUP_TOKEN_REGEX);
    if (attrMatch) {
        return {
            name: attrMatch.match[0],
            kind: SymbolKind.AttributeGroup,
            range: new vscode.Range(position.line, attrMatch.start, position.line, attrMatch.end),
        };
    }

    // Check for comdat
    const comdatMatch = matchAtPosition(codePart, col, COMDAT_TOKEN_REGEX);
    if (comdatMatch) {
        return {
            name: tokenText(line, comdatMatch.match[0], comdatMatch.start),
            kind: SymbolKind.Comdat,
            range: new vscode.Range(position.line, comdatMatch.start, position.line, comdatMatch.end),
        };
    }

    return null;
}

/**
 * The definition of a symbol. Locals and labels are looked up in the function they
 * belong to.
 */
export function getDefinition(
    parsed: ParsedDocument,
    kind: SymbolKind,
    name: string,
    functionName?: string
): SymbolDefinition | undefined {
    switch (kind) {
        case SymbolKind.LocalValue:
        case SymbolKind.Label:
            return functionName
                ? getFunctionSymbols(parsed, functionName).definitions.get(getSymbolKey(kind, name, functionName))
                : undefined;
        case SymbolKind.Metadata:
            if (isDigit(name.charCodeAt(1))) {
                return getCached(parsed.numberedMetadata, name, MAX_CACHED_METADATA, () =>
                    findNumberedMetadataDefinition(parsed, name)
                ) ?? undefined;
            }
            break;
    }
    return parsed.moduleDefinitions.get(getSymbolKey(kind, name));
}

/**
 * The uses of a symbol, which can include the name in its definition. Locals are looked
 * up in the function they belong to, and labels are used as `%label` locals.
 */
export function getReferences(
    parsed: ParsedDocument,
    kind: SymbolKind,
    name: string,
    functionName?: string
): readonly SymbolReference[] {
    switch (kind) {
        case SymbolKind.LocalValue:
            return functionName ? getFunctionSymbols(parsed, functionName).references.get(name) ?? [] : [];
        case SymbolKind.Label:
        case SymbolKind.Function:
            // Labels are used as locals and functions as globals.
            return [];
        default:
            return getCached(parsed.moduleReferences, getSymbolKey(kind, name), MAX_CACHED_REFERENCES, () =>
                findModuleReferences(parsed, kind, name)
            );
    }
}

/**
 * The definitions of functions and of everything outside them except numbered metadata,
 * each once and in document order.
 */
export function getModuleDefinitions(parsed: ParsedDocument): SymbolDefinition[] {
    // A function is defined both as a function and as a global.
    const seen = new Set<SymbolDefinition>();
    const result: SymbolDefinition[] = [];
    for (const definition of parsed.moduleDefinitions.values()) {
        if (!seen.has(definition)) {
            seen.add(definition);
            result.push(definition);
        }
    }
    return result;
}

/**
 * Resolve a cursor symbol to the definition kind used by providers.
 */
export function resolveSymbol(
    parsed: ParsedDocument,
    symbol: SymbolAtPosition
): ResolvedSymbol {
    const { kind, name, functionName } = symbol;

    // For local values and labels, look up with function scope
    if ((kind === SymbolKind.LocalValue || kind === SymbolKind.Label) && functionName) {
        const definition = getDefinition(parsed, kind, name, functionName);
        if (definition || kind === SymbolKind.Label) {
            return { definition, actualName: name, actualKind: kind };
        }

        // Labels are defined without the % prefix
        const labelName = name.substring(1);
        const label = getDefinition(parsed, SymbolKind.Label, labelName, functionName);
        if (label) {
            return { definition: label, actualName: labelName, actualKind: SymbolKind.Label };
        }
        return { definition: undefined, actualName: name, actualKind: kind };
    }

    // Try exact match first
    let definition = getDefinition(parsed, kind, name);
    if (definition) {
        return { definition, actualName: name, actualKind: kind };
    }

    // Outside functions, %name can only be a type
    if (kind === SymbolKind.LocalValue) {
        definition = getDefinition(parsed, SymbolKind.NamedType, name);
        if (definition) {
            return { definition, actualName: name, actualKind: SymbolKind.NamedType };
        }
    }

    // If it's a GlobalValue, try Function
    if (kind === SymbolKind.GlobalValue) {
        definition = getDefinition(parsed, SymbolKind.Function, name);
        if (definition) {
            return { definition, actualName: name, actualKind: SymbolKind.Function };
        }
    }

    return { definition: undefined, actualName: name, actualKind: kind };
}

/**
 * Get references for a resolved symbol.
 */
export function getReferencesForSymbol(
    parsed: ParsedDocument,
    symbol: SymbolAtPosition,
    resolved: ResolvedSymbol = resolveSymbol(parsed, symbol)
): readonly SymbolReference[] {
    if (resolved.actualKind === SymbolKind.LocalValue && symbol.functionName) {
        return getReferences(parsed, symbol.kind, symbol.name, symbol.functionName);
    }

    if (resolved.actualKind === SymbolKind.Label && symbol.functionName) {
        return getReferences(parsed, SymbolKind.LocalValue, `%${resolved.actualName}`, symbol.functionName);
    }

    if (resolved.actualKind === SymbolKind.NamedType) {
        return getReferences(parsed, SymbolKind.NamedType, symbol.name);
    }

    return getReferences(parsed, symbol.kind, symbol.name);
}

/**
 * Helper to find a regex match at a specific column position
 */
function matchAtPosition(
    line: string,
    col: number,
    regex: RegExp
): { match: RegExpExecArray; start: number; end: number } | null {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(line)) !== null) {
        const start = match.index;
        const end = match.index + match[0].length;
        if (col >= start && col <= end) {
            return { match, start, end };
        }
    }
    return null;
}

/**
 * Clear the cache for a document
 */
export function clearCache(uri: vscode.Uri): void {
    documentCache.delete(uri.toString());
}

/**
 * Clear all cached data
 */
export function clearAllCache(): void {
    documentCache.clear();
}
