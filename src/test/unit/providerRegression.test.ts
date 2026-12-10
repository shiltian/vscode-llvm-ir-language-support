/**
 * Provider-level regression tests for behavior that parser-only tests cannot cover.
 */

import * as assert from 'assert';

import { getRawSymbolAtPosition } from '../../llvmIrParser';
import { LLVMIRDefinitionProvider } from '../../providers/definitionProvider';
import { LLVMIRDocumentHighlightProvider } from '../../providers/documentHighlightProvider';
import { LLVMIRDocumentSymbolProvider } from '../../providers/documentSymbolProvider';
import { LLVMIRHoverProvider } from '../../providers/hoverProvider';
import { LLVMIRReferenceProvider } from '../../providers/referenceProvider';
import { LLVMIRRenameProvider } from '../../providers/renameProvider';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { vscodeMock } = require('../setup.js');

let documentCounter = 0;

function createMockDocument(content: string): any {
    const uniqueUri = `file:///provider_${++documentCounter}_${Date.now()}.ll`;
    const lines = content.split('\n');
    return {
        uri: vscodeMock.Uri.parse(uniqueUri),
        version: 1,
        getText: () => content,
        lineAt: (lineOrPosition: number | any) => {
            const lineNumber = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
            const text = lines[lineNumber] || '';
            return {
                lineNumber,
                text,
                range: new vscodeMock.Range(lineNumber, 0, lineNumber, text.length),
                rangeIncludingLineBreak: new vscodeMock.Range(lineNumber, 0, lineNumber, text.length),
                firstNonWhitespaceCharacterIndex: text.search(/\S/) === -1 ? text.length : text.search(/\S/),
                isEmptyOrWhitespace: text.trim().length === 0,
            };
        },
        lineCount: lines.length,
    };
}

const activeToken = { isCancellationRequested: false } as any;

/**
 * Ranges as sorted `line:character:text` strings, or null.
 */
function rangeTexts(doc: any, items: { range: any }[] | null | undefined): string[] | null {
    if (!items) {
        return null;
    }
    return items.map(({ range }) => {
        const text = doc.lineAt(range.start.line).text.substring(range.start.character, range.end.character);
        return `${range.start.line}:${range.start.character}:${text}`;
    }).sort();
}

function highlightTexts(doc: any, line: number, character: number): string[] | null {
    const highlights = new LLVMIRDocumentHighlightProvider().provideDocumentHighlights(
        doc,
        new vscodeMock.Position(line, character),
        activeToken
    ) as any[] | null;
    return rangeTexts(doc, highlights);
}

function definitionText(doc: any, line: number, character: number): string | null {
    const location = new LLVMIRDefinitionProvider().provideDefinition(
        doc,
        new vscodeMock.Position(line, character),
        activeToken
    ) as any;
    return location ? rangeTexts(doc, [location])![0] : null;
}

function referenceTexts(doc: any, line: number, character: number, includeDeclaration = true): string[] | null {
    const locations = new LLVMIRReferenceProvider().provideReferences(
        doc,
        new vscodeMock.Position(line, character),
        { includeDeclaration },
        activeToken
    ) as any[] | null;
    return rangeTexts(doc, locations);
}

const EVERY_KIND = `%T = type { i32 }
$c = comdat any
@g = global %T zeroinitializer, comdat($c)
@a = alias %T, ptr @g
@"q r" = global i32 0
define i32 @f(i32 %x) #0 !dbg !0 {
entry:
  %y = add i32 %x, 1
  br label %exit
exit:
  %p = getelementptr %T, ptr @g, i32 0, i32 0
  %v = load i32, ptr @"q r"
  call void @d(ptr @a)
  ret i32 %y
}
declare void @d(ptr)
attributes #0 = { nounwind }
!named = !{!0}
!0 = !{}`;

describe('LLVM IR Provider Regressions', () => {
    it('should find the definition of every kind of symbol', () => {
        const doc = createMockDocument(EVERY_KIND);

        for (const [line, character, definition] of [
            [10, 22, '0:0:%T'], [3, 12, '0:0:%T'], [2, 40, '1:0:$c'], [3, 20, '2:0:@g'], [12, 20, '3:0:@a'],
            [11, 23, '4:0:@"q r"'], [12, 13, '15:13:@d'], [5, 12, '5:11:@f'], [7, 16, '5:18:%x'], [13, 11, '7:2:%y'],
            [8, 12, '9:0:exit'], [9, 1, '9:0:exit'], [5, 23, '16:11:#0'], [5, 31, '18:0:!0'], [17, 12, '18:0:!0'],
            [17, 1, '17:0:!named'], [5, 26, null], [12, 3, null],
        ] as const) {
            assert.strictEqual(definitionText(doc, line, character), definition, `Definition at ${line}:${character}`);
        }
    });

    it('should describe every kind of symbol in hovers', () => {
        const doc = createMockDocument(EVERY_KIND);
        const hover = (line: number, character: number) => {
            const result = new LLVMIRHoverProvider().provideHover(
                doc,
                new vscodeMock.Position(line, character),
                activeToken
            ) as any;
            if (!result) {
                return null;
            }
            const parts = /^\*\*(.*)\*\*\n\n\n```llvm-ir\n([^]*)\n```\n\n\n(.*)$/.exec(result.contents.value);
            return [...parts!.slice(1), rangeTexts(doc, [result])![0]];
        };

        for (const [line, character, kind, code, location, symbol] of [
            [13, 11, 'Local Value', '%y = add i32 %x, 1', '*Defined at line 8* in `@f`', '13:10:%y'],
            [7, 16, 'Local Value', 'parameter %x', '*Defined at line 6* in `@f`', '7:15:%x'],
            [8, 12, 'Label', 'label exit', '*Defined at line 10* in `@f`', '8:11:%exit'],
            [5, 12, 'Function', 'define i32 @f(i32 %x) #0 !dbg !0 {', '*Defined at line 6*', '5:11:@f'],
            [12, 13, 'Function', 'declare void @d(ptr)', '*Defined at line 16*', '12:12:@d'],
            [3, 20, 'Global Variable', '@g = global %T zeroinitializer, comdat($c)', '*Defined at line 3*', '3:19:@g'],
            [12, 20, 'Global Variable', 'alias: @a = alias %T, ptr @g', '*Defined at line 4*', '12:19:@a'],
            [10, 22, 'Type Definition', '%T = type { i32 }', '*Defined at line 1*', '10:21:%T'],
            [2, 40, 'Comdat', '$c = comdat any', '*Defined at line 2*', '2:39:$c'],
            [5, 23, 'Attribute Group', 'attributes #0 = { nounwind }', '*Defined at line 17*', '5:22:#0'],
            [5, 31, 'Metadata', '!0 = !{}', '*Defined at line 19*', '5:30:!0'],
            [17, 1, 'Metadata', '!named = !{!0}', '*Defined at line 18*', '17:0:!named'],
        ] as const) {
            assert.deepStrictEqual(hover(line, character), [kind, code, location, symbol], `Hover at ${line}:${character}`);
        }
        assert.strictEqual(hover(5, 26), null, 'An attachment kind has no definition');
        assert.strictEqual(hover(12, 3), null, 'A keyword is not a symbol');
    });

    it('should offer the name without its prefix or quotes for renaming', () => {
        const doc = createMockDocument(EVERY_KIND);
        const rename = new LLVMIRRenameProvider();
        const prepare = (line: number, character: number) => {
            const result = rename.prepareRename(doc, new vscodeMock.Position(line, character), activeToken) as any;
            return [rangeTexts(doc, [result])![0], result.placeholder];
        };

        for (const [line, character, range, placeholder] of [
            [13, 11, '13:11:y', 'y'], [9, 1, '9:0:exit', 'exit'], [8, 12, '8:12:exit', 'exit'],
            [11, 23, '11:23:q r', 'q r'], [5, 12, '5:12:f', 'f'], [10, 22, '10:22:T', 'T'], [5, 23, '5:23:0', '0'],
            [5, 31, '5:31:0', '0'], [17, 1, '17:1:named', 'named'], [2, 40, '2:40:c', 'c'],
        ] as const) {
            assert.deepStrictEqual(prepare(line, character), [range, placeholder], `Rename at ${line}:${character}`);
        }
        assert.throws(() => prepare(5, 26), /Cannot find symbol definition/);
        assert.throws(() => prepare(12, 3), /Cannot rename this element/);
    });

    it('should show functions once and keep globals in document symbols', () => {
        const content = `@global = global i32 0
define void @main() {
entry:
  ret void
}`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRDocumentSymbolProvider();

        const symbols = provider.provideDocumentSymbols(doc, activeToken) as any[];
        assert.ok(Array.isArray(symbols), 'Document symbol provider should return symbols');

        assert.strictEqual(symbols.filter(symbol => symbol.name === '@main').length, 1);
        assert.strictEqual(symbols.filter(symbol => symbol.name === '@global').length, 1);
    });

    it('should stop listing document symbols when cancelled', () => {
        const doc = createMockDocument(`define void @f() {
  ret void
}`);
        const provider = new LLVMIRDocumentSymbolProvider();
        const cancelledToken = { isCancellationRequested: true } as any;

        assert.strictEqual(provider.provideDocumentSymbols(doc, cancelledToken), null);
        assert.strictEqual((provider.provideDocumentSymbols(doc, activeToken) as any[]).length, 1, 'The cancelled parse is not cached');
    });

    it('should cover the closing brace in function symbol ranges', () => {
        const doc = createMockDocument(`define void @f() {
entry:
  ret void
}  ; end of @f
define void @g() {
  ret void`);
        const symbols = new LLVMIRDocumentSymbolProvider().provideDocumentSymbols(doc, activeToken) as any[];
        const rangeOf = (name: string) => {
            const { start, end } = symbols.find(symbol => symbol.name === name).range;
            return `${start.line}:${start.character}-${end.line}:${end.character}`;
        };

        assert.strictEqual(rangeOf('@f'), '0:0-3:14');
        assert.strictEqual(rangeOf('@g'), '4:0-5:10', 'A function that is still being typed');
    });

    it('should rename ordinary symbols without their prefix', () => {
        const content = `define i32 @test(i32 %arg) {
entry:
  %value = add i32 %arg, 1
  ret i32 %value
}`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRRenameProvider();
        const edits = provider.provideRenameEdits(doc, new vscodeMock.Position(2, 4), 'renamed', activeToken);

        const fileEdits = (edits as any).get(doc.uri);
        assert.deepStrictEqual(rangeTexts(doc, fileEdits), ['2:3:value', '3:11:value']);
        assert.ok(fileEdits.every((edit: any) => edit.newText === 'renamed'));
    });

    it('should reject invalid unquoted rename names', () => {
        const content = `define i32 @test() {
entry:
  %value = add i32 1, 2
  ret i32 %value
}`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRRenameProvider();

        assert.throws(
            () => provider.provideRenameEdits(doc, new vscodeMock.Position(2, 4), 'bad name', activeToken),
            /Invalid LLVM IR name/
        );
    });

    it('should preserve quoted identifier delimiters during rename', () => {
        const content = `define void @"foo bar"() {
entry:
  call void @"foo bar"()
  ret void
}`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRRenameProvider();
        const edits = provider.provideRenameEdits(doc, new vscodeMock.Position(0, 15), 'baz qux', activeToken);

        const fileEdits = (edits as any).get(doc.uri);
        assert.deepStrictEqual(rangeTexts(doc, fileEdits), ['0:14:foo bar', '2:14:foo bar'], 'Only the inside of the quotes');
        assert.ok(fileEdits.every((edit: any) => edit.newText === 'baz qux'));
    });

    it('should rename label definitions and label references', () => {
        const content = `define void @test() {
entry:
  br label %exit
exit:
  ret void
}`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRRenameProvider();
        const edits = provider.provideRenameEdits(doc, new vscodeMock.Position(3, 1), 'done', activeToken);

        const fileEdits = (edits as any).get(doc.uri);
        assert.deepStrictEqual(rangeTexts(doc, fileEdits), ['2:12:exit', '3:0:exit']);
        assert.ok(fileEdits.every((edit: any) => edit.newText === 'done'));
    });

    it('should report each label use once', () => {
        const doc = createMockDocument(`define i32 @test(i1 %c) {
entry:
  br i1 %c, label %exit, label %loop
loop:
  br label %exit
exit:
  %p = phi i32 [ 0, %entry ], [ 1, %loop ]
  ret i32 %p
}`);
        const exit = ['2:18:%exit', '4:11:%exit', '5:0:exit'];
        const loop = ['2:31:%loop', '3:0:loop', '6:35:%loop'];

        assert.deepStrictEqual(highlightTexts(doc, 5, 1), exit, 'Highlights from the label definition');
        assert.deepStrictEqual(highlightTexts(doc, 2, 20), exit, 'Highlights from a label use');
        assert.deepStrictEqual(referenceTexts(doc, 3, 1), loop, 'References from the label definition');
        assert.deepStrictEqual(referenceTexts(doc, 6, 36), loop, 'References from a phi incoming block');
        assert.deepStrictEqual(referenceTexts(doc, 1, 1, false), ['6:20:%entry']);
    });

    it('should scope functions whose body starts after the define line', () => {
        const nextLine = createMockDocument(`define i64 @foo (i64 %a, i64 %b)
{
  %1 = sub i64 %a, %b
  ret i64 %1
}
define i64 @bar(i64 %a) {
  ret i64 %a
}`);
        assert.deepStrictEqual(referenceTexts(nextLine, 2, 16), ['0:21:%a', '2:15:%a']);

        const multiLine = createMockDocument(`define { i32, i32 } @f(i32 %x,
                       i32 %y) {
entry:
  %s = add i32 %x, %y
  %r = insertvalue { i32, i32 } undef, i32 %s, 0
  ret { i32, i32 } %r
}
define void @g() { ret void }
@h = global i32 0
define i32 @k(i32 %s, i32 %x) {
  ret i32 %s
}`);
        assert.deepStrictEqual(referenceTexts(multiLine, 3, 16), ['0:27:%x', '3:15:%x']);
        assert.deepStrictEqual(referenceTexts(multiLine, 4, 44), ['3:2:%s', '4:43:%s']);
        assert.deepStrictEqual(referenceTexts(multiLine, 5, 20), ['4:2:%r', '5:19:%r']);
    });

    it('should end an unclosed function where the next one or module-level code starts', () => {
        const doc = createMockDocument(`define i32 @broken(i32 %a) {
entry:
  %x = add i32 %a, 1
declare void @use(ptr %a)
define i32 @next(i32 %a) {
entry:
  %y = add i32 %a, 2
  ret i32 %y
}
define i32 @typing(i32 %a) {
entry:
  %z = add i32 %a, 3`);

        assert.deepStrictEqual(referenceTexts(doc, 2, 16), ['0:23:%a', '2:15:%a'], 'Locals of the unclosed function');
        assert.strictEqual(definitionText(doc, 3, 23), null, 'A declaration is outside the unclosed function');
        assert.deepStrictEqual(referenceTexts(doc, 6, 16), ['4:21:%a', '6:15:%a'], 'Locals of the next function');
        assert.deepStrictEqual(referenceTexts(doc, 11, 16), ['11:15:%a', '9:23:%a'], 'Locals of a function being typed');
    });

    it('should treat blockaddress labels as labels of the named function', () => {
        const doc = createMockDocument(`@table = constant [2 x ptr] [ptr blockaddress(@f, %a), ptr blockaddress(@f, %b)]
define void @f(i1 %c) {
entry:
  br i1 %c, label %a, label %b
a:
  ret void
b:
  indirectbr ptr blockaddress(@f, %a), [label %a]
}
define void @g() {
entry:
  br label %b
b:
  call void @use(ptr blockaddress(@f, %b))
  br label %b
}
declare void @use(ptr)`);
        const labelA = ['0:50:%a', '3:18:%a', '4:0:a', '7:34:%a', '7:46:%a'];
        const labelB = ['0:76:%b', '13:38:%b', '3:28:%b', '6:0:b'];

        assert.deepStrictEqual(referenceTexts(doc, 4, 0), labelA);
        assert.deepStrictEqual(referenceTexts(doc, 0, 51), labelA);
        assert.deepStrictEqual(referenceTexts(doc, 6, 0), labelB);
        assert.deepStrictEqual(referenceTexts(doc, 13, 39), labelB);
        assert.strictEqual(definitionText(doc, 0, 77), '6:0:b');
        assert.deepStrictEqual(referenceTexts(doc, 12, 0), ['11:11:%b', '12:0:b', '14:11:%b'], 'A label of the same name in @g');

        const edits = new LLVMIRRenameProvider().provideRenameEdits(doc, new vscodeMock.Position(6, 0), 'done', activeToken);
        assert.deepStrictEqual(rangeTexts(doc, (edits as any).get(doc.uri)), ['0:77:b', '13:39:b', '3:29:b', '6:0:b']);
    });

    it('should keep type references apart from locals with the same name', () => {
        const doc = createMockDocument(`%0 = type { i32 }
%T = type { i32 }
define i32 @f(ptr %p) {
entry:
  %0 = load %0, ptr %p
  %1 = extractvalue %0 %0, 0
  ret i32 %1
}
define void @g(ptr %T) {
entry:
  %0 = alloca %0
  %1 = load %0, ptr %0
  %v = load %T, ptr %T
  %w = getelementptr inbounds %T, ptr %T, i64 0, i32 0
  call void @use(%0 %1, ptr byval(%T) %T)
  ret void
}
declare void @use(%0, ptr)`);
        const type0 = ['0:0:%0', '10:14:%0', '11:12:%0', '14:17:%0', '17:18:%0', '4:12:%0', '5:20:%0'];
        const typeT = ['12:12:%T', '13:30:%T', '14:34:%T', '1:0:%T'];
        const paramT = ['12:20:%T', '13:38:%T', '14:38:%T', '8:19:%T'];

        for (const [line, character] of [[0, 1], [4, 13], [5, 21], [10, 15], [14, 18], [17, 19]]) {
            assert.deepStrictEqual(referenceTexts(doc, line, character), type0, `Type %0 from ${line}:${character}`);
            assert.strictEqual(definitionText(doc, line, character), '0:0:%0');
        }
        assert.deepStrictEqual(referenceTexts(doc, 5, 24), ['4:2:%0', '5:23:%0'], 'Local %0 in @f');
        assert.strictEqual(definitionText(doc, 5, 24), '4:2:%0');
        assert.deepStrictEqual(referenceTexts(doc, 11, 21), ['10:2:%0', '11:20:%0'], 'Local %0 in @g');
        assert.strictEqual(definitionText(doc, 11, 21), '10:2:%0');

        for (const [line, character] of [[1, 1], [12, 13], [13, 31], [14, 35]]) {
            assert.deepStrictEqual(referenceTexts(doc, line, character), typeT, `Type %T from ${line}:${character}`);
        }
        for (const [line, character] of [[8, 20], [12, 21], [13, 39], [14, 39]]) {
            assert.deepStrictEqual(referenceTexts(doc, line, character), paramT, `Parameter %T from ${line}:${character}`);
        }
    });

    it('should define unnamed and multi-line parameters and unnamed entry blocks', () => {
        const doc = createMockDocument(`%struct.T = type { i32 }
define i32 @unnamed(%struct.T, i32) {
  %3 = add i32 %1, 1
  br label %4
4:
  %5 = phi i32 [ %3, %2 ]
  ret i32 %5
}
define void @multi(i32 %a,
                   ptr byval(%struct.T) %p,
                   i32) {
entry:
  %s = add i32 %a, %0
  store i32 %s, ptr %p
  ret void
}
define i32 @named(i1 %c) {
  br i1 %c, label %1, label %2
1:
  br label %2
2:
  %r = phi i32 [ 0, %0 ], [ 1, %1 ]
  ret i32 %r
}`);

        assert.strictEqual(definitionText(doc, 1, 21), '0:0:%struct.T', 'An unnamed parameter is not named after its type');
        assert.deepStrictEqual(referenceTexts(doc, 2, 16), ['1:31:i32', '2:15:%1'], 'Unnamed parameters are numbered');
        assert.deepStrictEqual(referenceTexts(doc, 5, 22), ['2:2:', '5:21:%2'], 'The entry block follows the parameters');

        assert.deepStrictEqual(referenceTexts(doc, 12, 16), ['12:15:%a', '8:23:%a']);
        assert.deepStrictEqual(referenceTexts(doc, 13, 21), ['13:20:%p', '9:40:%p'], 'A parameter on a later header line');
        assert.deepStrictEqual(referenceTexts(doc, 12, 20), ['10:19:i32', '12:19:%0']);
        assert.strictEqual(definitionText(doc, 9, 30), '0:0:%struct.T');

        assert.deepStrictEqual(referenceTexts(doc, 21, 21), ['17:2:', '21:20:%0'], 'An unnamed entry block after named parameters');
        assert.strictEqual(definitionText(doc, 21, 32), '18:0:1');

        const rename = new LLVMIRRenameProvider();
        for (const [line, character] of [[21, 21], [12, 20]]) {
            assert.throws(
                () => rename.prepareRename(doc, new vscodeMock.Position(line, character), activeToken),
                /implicitly numbered/
            );
        }
    });

    it('should accept every character LLVM allows in metadata names', () => {
        const doc = createMockDocument(`define void @f() !my-kind !0 {
  ret void, !a$b !1
}
!my-md = !{!0}
!$dollar = !{!1}
!.dot = !{!0}
!0 = !{}
!1 = !{}`);
        const symbols = new LLVMIRDocumentSymbolProvider().provideDocumentSymbols(doc, activeToken) as any[];
        assert.deepStrictEqual(
            symbols.filter(symbol => symbol.name.startsWith('!')).map(symbol => symbol.name).sort(),
            ['!$dollar', '!.dot', '!my-md']
        );
        assert.strictEqual(definitionText(doc, 3, 4), '3:0:!my-md');
        for (const [line, character, name] of [[0, 23, '!my-kind'], [1, 14, '!a$b'], [5, 3, '!.dot']] as const) {
            assert.strictEqual(getRawSymbolAtPosition(doc, new vscodeMock.Position(line, character))?.name, name);
        }

        const edits = new LLVMIRRenameProvider().provideRenameEdits(doc, new vscodeMock.Position(3, 4), 'your-md', activeToken);
        assert.deepStrictEqual(rangeTexts(doc, (edits as any).get(doc.uri)), ['3:1:my-md']);
    });

    it('should rename comdats that a bare comdat keyword names implicitly', () => {
        const doc = createMockDocument(`$g = comdat any
$f = comdat any
$h = comdat any
@g = global i32 0, comdat
@g.extra = global i32 1, comdat($g)
@h = global i32 2, comdat
define void @f() comdat {
  ret void
}
define void @f.extra() comdat($f) {
  ret void
}
$orphan = comdat any`);
        const rename = new LLVMIRRenameProvider();
        const renameEdits = (line: number, character: number, newName: string) => {
            const edits = rename.provideRenameEdits(doc, new vscodeMock.Position(line, character), newName, activeToken);
            return (edits as any).get(doc.uri).map((edit: any) => {
                const { start, end } = edit.range;
                return `${start.line}:${start.character}:${doc.lineAt(start.line).text.substring(start.character, end.character)}=${edit.newText}`;
            }).sort();
        };

        assert.deepStrictEqual(referenceTexts(doc, 0, 1), ['0:0:$g', '3:19:comdat', '4:32:$g']);
        assert.deepStrictEqual(renameEdits(0, 1, 'grp'), ['0:1:g=grp', '3:19:comdat=comdat($grp)', '4:33:g=grp']);
        assert.deepStrictEqual(renameEdits(3, 1, 'k'), ['0:1:g=k', '3:1:g=k', '4:33:g=k'], 'The global takes its comdat along');
        assert.deepStrictEqual(renameEdits(6, 13, 'ff'), ['1:1:f=ff', '6:13:f=ff', '9:31:f=ff']);
        assert.deepStrictEqual(renameEdits(4, 1, 'y'), ['4:1:g.extra=y'], 'An explicit comdat keeps its name');
        assert.throws(() => renameEdits(3, 1, 'orphan'), /Comdat \$orphan already exists/);
    });

    it('should not find symbols inside quoted names', () => {
        const doc = createMockDocument(`@"use %x" = global i32 0
define void @"f(x"(i32 %"a, b", i32 %x) #0 {
  %"y!0 #0" = add i32 %"a, b", %x, !custom !0
  store i32 %"y!0 #0", ptr @"use %x"
  ret void
}
attributes #0 = { nounwind }
!0 = !{}`);

        assert.deepStrictEqual(referenceTexts(doc, 2, 32), ['1:36:%x', '2:31:%x']);
        assert.deepStrictEqual(referenceTexts(doc, 7, 1), ['2:43:!0', '7:0:!0']);
        assert.deepStrictEqual(referenceTexts(doc, 6, 12), ['1:40:#0', '6:11:#0']);
        assert.deepStrictEqual(referenceTexts(doc, 3, 30), ['0:0:@"use %x"', '3:27:@"use %x"']);
        assert.strictEqual(definitionText(doc, 2, 24), '1:23:%"a, b"', 'A comma inside a quoted parameter name');

        const edits = new LLVMIRRenameProvider().provideRenameEdits(doc, new vscodeMock.Position(2, 24), 'c d', activeToken);
        assert.deepStrictEqual(rangeTexts(doc, (edits as any).get(doc.uri)), ['1:25:a, b', '2:24:a, b']);
    });

    it('should cut off long definitions in hovers', () => {
        const initializer = Array(2000).fill('i32 0').join(', ');
        const doc = createMockDocument(`@big = global [2000 x i32] [${initializer}]
@small = global i32 0
define i32 @f() {
  %a = load i32, ptr @big
  %b = load i32, ptr @small
  ret i32 %a
}`);
        const hoverText = (line: number, character: number) => (new LLVMIRHoverProvider().provideHover(
            doc,
            new vscodeMock.Position(line, character),
            activeToken
        ) as any).contents.value as string;

        const big = hoverText(3, 22);
        assert.ok(big.length < 1200, `Hover is ${big.length} characters long`);
        assert.ok(big.includes('\n@big = global [2000 x i32] [i32 0, i32 0, '));
        assert.ok(big.includes(' …\n'));
        assert.ok(hoverText(4, 22).includes('\n@small = global i32 0\n'), 'Short definitions are shown whole');
    });

    it('should reject renames to a name that is already taken', () => {
        const doc = createMockDocument(`%T = type { i32 }
%U = type { i64 }
$c = comdat any
$d = comdat any
@g = global i32 0, comdat($c)
@h = global i32 1, comdat($d)
define void @f(i32 %a, i32 %b) #0 {
entry:
  %"a b" = add i32 %a, %b, !custom !0
  br label %bb
bb:
  %t = alloca %T
  ret void, !custom !1
}
define void @other(i32 %c) #1 {
  ret void
}
attributes #0 = { nounwind }
attributes #1 = { noinline }
!0 = !{}
!1 = !{}`);
        const rename = (line: number, character: number, newName: string) =>
            new LLVMIRRenameProvider().provideRenameEdits(doc, new vscodeMock.Position(line, character), newName, activeToken);

        for (const [line, character, newName] of [
            [6, 21, 'b'], [6, 21, 'bb'], [10, 0, 'a'], [9, 13, 'b'], [8, 4, 'b'],
            [4, 1, 'f'], [6, 13, 'h'], [0, 1, 'U'], [19, 1, '1'], [17, 12, '1'], [2, 1, 'd'],
        ] as const) {
            assert.throws(() => rename(line, character, newName), /already exists/, `Renaming ${line}:${character} to ${newName}`);
        }

        assert.ok(rename(6, 21, 'c'), 'A local of another function does not collide');
        assert.ok(rename(0, 1, 'a'), 'Types and locals do not collide');
        assert.ok(rename(4, 1, 'c'), 'Globals and comdats do not collide');
        assert.ok(rename(6, 21, 'a'), 'Renaming to the same name');
    });

    it('should keep numbering valid when renaming', () => {
        const doc = createMockDocument(`%T = type { i32 }
%0 = type { i64 }
@g = global i32 0
define i32 @numbered(i32 %0) #0 {
  %2 = add i32 %0, 1
  br label %3
3:
  %r = phi i32 [ %2, %1 ]
  ret i32 %r
}
attributes #0 = { nounwind }
!0 = !{}
!named = !{!0}
define i32 @unused(i32 %0, i32) {
  ret i32 %0
}`);
        const rename = (line: number, character: number, newName: string) =>
            new LLVMIRRenameProvider().provideRenameEdits(doc, new vscodeMock.Position(line, character), newName, activeToken);

        for (const [line, character, newName, error] of [
            [4, 3, '7', /renamed to a number/],
            [7, 3, '5', /renamed to a number/],
            [6, 0, '9', /renamed to a number/],
            [2, 1, '1', /renamed to a number/],
            [3, 13, '4', /renamed to a number/],
            [11, 1, 'foo', /another number/],
            [12, 1, '3', /another name/],
            [3, 27, 'x', /renumber the unnamed value %1, which is used/],
        ] as const) {
            assert.throws(() => rename(line, character, newName), error, `Renaming ${line}:${character} to ${newName}`);
        }

        for (const [line, character, newName] of [
            [4, 3, 'sum'], [6, 0, 'exit'], [11, 1, '7'], [12, 1, 'other'], [0, 1, '5'], [1, 1, 'T2'], [10, 12, '5'],
            [14, 11, 'x'],
        ] as const) {
            assert.ok(rename(line, character, newName), `Renaming ${line}:${character} to ${newName}`);
        }
    });

    it('should not report an error when a rename is cancelled', () => {
        const doc = createMockDocument(`define i32 @f(i32 %a) {
  ret i32 %a
}`);
        const rename = new LLVMIRRenameProvider();
        const position = new vscodeMock.Position(1, 11);
        const cancelledToken = { isCancellationRequested: true } as any;

        assert.strictEqual(rename.prepareRename(doc, position, cancelledToken), null);
        assert.strictEqual(rename.provideRenameEdits(doc, position, 'b', cancelledToken), null);
        assert.ok(rename.prepareRename(doc, position, activeToken));
        assert.throws(() => rename.prepareRename(doc, new vscodeMock.Position(1, 3), activeToken), /Cannot rename/);
    });

    it('should return nothing from every provider when cancelled', () => {
        const doc = createMockDocument(EVERY_KIND);
        const cancelledToken = { isCancellationRequested: true } as any;

        for (const [line, character] of [[13, 11], [3, 20], [5, 31]]) {
            const position = new vscodeMock.Position(line, character);
            assert.strictEqual(new LLVMIRDefinitionProvider().provideDefinition(doc, position, cancelledToken), null);
            assert.strictEqual(
                new LLVMIRReferenceProvider().provideReferences(doc, position, { includeDeclaration: true }, cancelledToken),
                null
            );
            assert.strictEqual(
                new LLVMIRDocumentHighlightProvider().provideDocumentHighlights(doc, position, cancelledToken),
                null
            );
            assert.strictEqual(new LLVMIRHoverProvider().provideHover(doc, position, cancelledToken), null);
        }
        assert.strictEqual(definitionText(doc, 13, 11), '7:2:%y', 'A cancelled request leaves nothing behind');
    });

    it('should only highlight numbered metadata uses', () => {
        const doc = createMockDocument(`define void @test(ptr %p) !custom !5 {
  %v = load i32, ptr %p, align 4, !my.kind !6
  ret void
}
!llvm.module.flags = !{!0}
!0 = !{i32 1, !"wchar_size", i32 4}
!5 = distinct !{!0}
!6 = !{!0}`);

        assert.deepStrictEqual(highlightTexts(doc, 4, 24), ['4:23:!0', '5:0:!0', '6:16:!0', '7:7:!0']);
        assert.deepStrictEqual(highlightTexts(doc, 4, 1), ['4:0:!llvm.module.flags']);
        assert.strictEqual(highlightTexts(doc, 0, 27), null, 'An attachment kind is not a symbol');
        assert.strictEqual(highlightTexts(doc, 1, 35), null, 'An attachment kind is not a symbol');
    });

    it('should highlight symbols with hundreds of thousands of references', () => {
        const count = 200000;
        const content = `@g = global [${count} x ptr] [${Array(count).fill('ptr @g').join(', ')}]`;
        const doc = createMockDocument(content);
        const provider = new LLVMIRDocumentHighlightProvider();

        const highlights = provider.provideDocumentHighlights(doc, new vscodeMock.Position(0, 1), activeToken) as any[];
        assert.ok(Array.isArray(highlights), 'Highlights should be returned');
        assert.strictEqual(highlights.length, count + 1, 'Definition and every use should be highlighted');
    });
});
