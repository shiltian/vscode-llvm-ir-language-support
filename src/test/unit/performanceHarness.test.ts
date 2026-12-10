/**
 * Performance bounds for the parser and providers, on generated modules shaped like
 * clang -O2 -g output, where most lines are debug info.
 */

import * as assert from 'assert';

import { LLVMIRDefinitionProvider } from '../../providers/definitionProvider';
import { LLVMIRDocumentHighlightProvider } from '../../providers/documentHighlightProvider';
import { LLVMIRDocumentSymbolProvider } from '../../providers/documentSymbolProvider';
import { LLVMIRReferenceProvider } from '../../providers/referenceProvider';
import { LLVMIRRenameProvider } from '../../providers/renameProvider';
import { clearCache, parseDocument } from '../../llvmIrParser';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { vscodeMock } = require('../setup.js');

// On a 2021 workstation, an edit takes about 0.2 µs per line of these modules and the
// lookups together about 0.3 µs, while indexing the whole document on every edit costs
// over 4 µs. The bounds leave room for slower machines and catch that on faster ones.
const MAX_EDIT_MICROSECONDS_PER_LINE = 1;
const MAX_LOOKUPS_MICROSECONDS_PER_LINE = 2;
// Linear time is four times as long, and quadratic sixteen.
const MAX_GROWTH_WITH_FOUR_TIMES_THE_LINES = 8;
// The fastest run is the one least disturbed by garbage collection and other work.
const RUNS = 5;

const MODULE_METADATA = [
    '!0 = !DIGlobalVariableExpression(var: !1, expr: !DIExpression())',
    '!1 = distinct !DIGlobalVariable(name: "count", scope: !2, file: !3, line: 1, type: !5, isLocal: false, isDefinition: true)',
    '!2 = distinct !DICompileUnit(language: DW_LANG_C11, file: !3, producer: "clang version 23.0.0", isOptimized: true, runtimeVersion: 0, emissionKind: FullDebug, globals: !4, splitDebugInlining: false, nameTableKind: None)',
    '!3 = !DIFile(filename: "perf.c", directory: "/tmp")',
    '!4 = !{!0}',
    '!5 = !DIBasicType(name: "int", size: 32, encoding: DW_ATE_signed)',
    '!6 = !{i32 7, !"Dwarf Version", i32 5}',
    '!7 = !{i32 2, !"Debug Info Version", i32 3}',
    '!8 = !{i32 1, !"wchar_size", i32 4}',
    '!9 = !{!"clang version 23.0.0"}',
    '!10 = !DISubroutineType(types: !11)',
    '!11 = !{!5, !12, !5}',
    '!12 = !DIDerivedType(tag: DW_TAG_pointer_type, baseType: !13, size: 64)',
    '!13 = distinct !DICompositeType(tag: DW_TAG_structure_type, name: "node", file: !3, line: 2, size: 128, elements: !14)',
    '!14 = !{!15, !16, !17}',
    '!15 = !DIDerivedType(tag: DW_TAG_member, name: "kind", scope: !13, file: !3, line: 3, baseType: !5, size: 32)',
    '!16 = !DIDerivedType(tag: DW_TAG_member, name: "value", scope: !13, file: !3, line: 4, baseType: !5, size: 32, offset: 32)',
    '!17 = !DIDerivedType(tag: DW_TAG_member, name: "next", scope: !13, file: !3, line: 5, baseType: !12, size: 64, offset: 64)',
    '!18 = !{!19, !19, i64 0}',
    '!19 = !{!"int", !20, i64 0}',
    '!20 = !{!"omnipotent char", !21, i64 0}',
    '!21 = !{!"Simple C/C++ TBAA"}',
    '!22 = !{!23, !19, i64 4}',
    '!23 = !{!"node", !19, i64 0, !19, i64 4, !24, i64 8}',
    '!24 = !{!"any pointer", !20, i64 0}',
    '!25 = !{!"llvm.loop.mustprogress"}',
];
const METADATA_PER_FUNCTION = 20;

/**
 * A module with `functionCount` functions that loop over a list, each with 26 lines of
 * code and 20 metadata nodes.
 */
function generateDebugModule(functionCount: number): string {
    const code = [
        "; ModuleID = 'perf.c'",
        'source_filename = "perf.c"',
        'target datalayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128"',
        'target triple = "x86_64-unknown-linux-gnu"',
        '',
        '%struct.node = type { i32, i32, ptr }',
        '',
        '@count = dso_local global i32 0, align 4, !dbg !0',
        '',
    ];
    const metadata = [...MODULE_METADATA];
    for (let index = 0; index < functionCount; index++) {
        const first = MODULE_METADATA.length + index * METADATA_PER_FUNCTION;
        const md = (offset: number) => `!${first + offset}`;
        const line = 10 + index * 10;
        const callee = index > 0 ? `@f${index - 1}` : '@leaf';
        code.push(
            `define dso_local i32 @f${index}(ptr noundef %n, i32 noundef %x) local_unnamed_addr #0 !dbg ${md(0)} {`,
            'entry:',
            `    #dbg_value(ptr %n, ${md(2)}, !DIExpression(), ${md(6)})`,
            `    #dbg_value(i32 %x, ${md(3)}, !DIExpression(), ${md(6)})`,
            `  %value = getelementptr inbounds %struct.node, ptr %n, i64 0, i32 1, !dbg ${md(7)}`,
            `  %0 = load i32, ptr %value, align 4, !dbg ${md(7)}, !tbaa !22`,
            `  %cmp = icmp sgt i32 %0, %x, !dbg ${md(8)}`,
            `  br i1 %cmp, label %loop, label %exit, !dbg ${md(8)}`,
            '',
            'loop:                                             ; preds = %entry, %loop',
            '  %i = phi i32 [ %inc, %loop ], [ 0, %entry ]',
            `    #dbg_value(i32 %i, ${md(4)}, !DIExpression(), ${md(9)})`,
            `  %call = tail call i32 ${callee}(ptr noundef %n, i32 noundef %i), !dbg ${md(10)}`,
            `  %1 = load i32, ptr @count, align 4, !dbg ${md(12)}, !tbaa !18`,
            `  %add = add nsw i32 %1, %call, !dbg ${md(12)}`,
            `  store i32 %add, ptr @count, align 4, !dbg ${md(12)}, !tbaa !18`,
            `  tail call void @sink(i32 noundef %add), !dbg ${md(13)}`,
            `  %inc = add nuw nsw i32 %i, 1, !dbg ${md(14)}`,
            `  %exitcond = icmp eq i32 %inc, %0, !dbg ${md(15)}`,
            `  br i1 %exitcond, label %exit, label %loop, !dbg ${md(9)}, !llvm.loop ${md(17)}`,
            '',
            'exit:                                             ; preds = %loop, %entry',
            '  %result = phi i32 [ 0, %entry ], [ %add, %loop ]',
            `  ret i32 %result, !dbg ${md(16)}`,
            '}',
            ''
        );
        metadata.push(
            `${md(0)} = distinct !DISubprogram(name: "f${index}", scope: !3, file: !3, line: ${line}, type: !10, scopeLine: ${line}, flags: DIFlagPrototyped | DIFlagAllCallsDescribed, spFlags: DISPFlagDefinition | DISPFlagOptimized, unit: !2, retainedNodes: ${md(1)})`,
            `${md(1)} = !{${md(2)}, ${md(3)}, ${md(4)}}`,
            `${md(2)} = !DILocalVariable(name: "n", arg: 1, scope: ${md(0)}, file: !3, line: ${line}, type: !12)`,
            `${md(3)} = !DILocalVariable(name: "x", arg: 2, scope: ${md(0)}, file: !3, line: ${line}, type: !5)`,
            `${md(4)} = !DILocalVariable(name: "i", scope: ${md(5)}, file: !3, line: ${line + 2}, type: !5)`,
            `${md(5)} = distinct !DILexicalBlock(scope: ${md(0)}, file: !3, line: ${line + 2}, column: 3)`,
            `${md(6)} = !DILocation(line: 0, scope: ${md(0)})`,
            `${md(7)} = !DILocation(line: ${line + 1}, column: 10, scope: ${md(0)})`,
            `${md(8)} = !DILocation(line: ${line + 1}, column: 7, scope: ${md(0)})`,
            `${md(9)} = !DILocation(line: 0, scope: ${md(5)})`,
            `${md(10)} = !DILocation(line: ${line + 3}, column: 14, scope: ${md(11)})`,
            `${md(11)} = distinct !DILexicalBlock(scope: ${md(5)}, file: !3, line: ${line + 2}, column: 3)`,
            `${md(12)} = !DILocation(line: ${line + 3}, column: 11, scope: ${md(11)})`,
            `${md(13)} = !DILocation(line: ${line + 4}, column: 5, scope: ${md(11)})`,
            `${md(14)} = !DILocation(line: ${line + 2}, column: 30, scope: ${md(11)})`,
            `${md(15)} = !DILocation(line: ${line + 2}, column: 21, scope: ${md(11)})`,
            `${md(16)} = !DILocation(line: ${line + 6}, column: 3, scope: ${md(0)})`,
            `${md(17)} = distinct !{${md(17)}, ${md(18)}, ${md(19)}, !25}`,
            `${md(18)} = !DILocation(line: ${line + 2}, column: 3, scope: ${md(5)})`,
            `${md(19)} = !DILocation(line: ${line + 5}, column: 3, scope: ${md(5)})`
        );
    }
    code.push(
        'declare i32 @leaf(ptr noundef, i32 noundef) local_unnamed_addr #1',
        '',
        'declare void @sink(i32 noundef) local_unnamed_addr #1',
        '',
        'attributes #0 = { nounwind uwtable "frame-pointer"="none" "target-cpu"="x86-64" }',
        'attributes #1 = { "frame-pointer"="none" "target-cpu"="x86-64" }',
        '',
        '!llvm.dbg.cu = !{!2}',
        '!llvm.module.flags = !{!6, !7, !8}',
        '!llvm.ident = !{!9}',
        ''
    );
    return [...code, ...metadata, ''].join('\n');
}

let documentCounter = 0;

function createMockDocument(content: string): any {
    const lines = content.split('\n');
    return {
        uri: vscodeMock.Uri.parse(`file:///perf_${++documentCounter}.ll`),
        version: 1,
        getText: () => content,
        // Only the text, which is all the parser reads, so the mock adds little to timings
        lineAt: (lineOrPosition: number | any) => {
            const lineNumber = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
            return { lineNumber, text: lines[lineNumber] ?? '' };
        },
        lineCount: lines.length,
    };
}

/**
 * The position `offset` characters into the first occurrence of `text` from `fromLine`.
 */
function findPosition(document: any, fromLine: number, text: string, offset = 1): any {
    for (let line = fromLine; line < document.lineCount; line++) {
        const character = document.lineAt(line).text.indexOf(text);
        if (character >= 0) {
            return new vscodeMock.Position(line, character + offset);
        }
    }
    throw new Error(`${text} is not in the document after line ${fromLine}`);
}

/**
 * The fastest of a few runs of `measure`, in milliseconds, each after `prepare`.
 */
function fastest(prepare: () => void, measure: () => void): number {
    let best = Infinity;
    for (let run = 0; run < RUNS; run++) {
        prepare();
        const start = process.hrtime.bigint();
        measure();
        best = Math.min(best, Number(process.hrtime.bigint() - start) / 1_000_000);
    }
    return best;
}

const activeToken = { isCancellationRequested: false } as any;
const definitionProvider = new LLVMIRDefinitionProvider();
const highlightProvider = new LLVMIRDocumentHighlightProvider();
const referenceProvider = new LLVMIRReferenceProvider();
const renameProvider = new LLVMIRRenameProvider();
const symbolProvider = new LLVMIRDocumentSymbolProvider();

/**
 * A generated module, and symbols in its middle function to look up.
 */
class GeneratedModule {
    readonly document: any;
    private readonly cursor: any;
    private readonly local: any;
    private readonly global: any;
    private readonly type: any;
    private readonly access: any;
    private readonly location: any;
    private readonly locationLine: number;

    constructor(readonly functionCount: number) {
        this.document = createMockDocument(generateDebugModule(functionCount));
        const middle = findPosition(this.document, 0, `@f${functionCount >> 1}(`).line;
        this.cursor = findPosition(this.document, middle, '%add =');
        this.local = findPosition(this.document, middle, '%call =');
        this.global = findPosition(this.document, middle, '@sink(');
        this.type = findPosition(this.document, middle, '%struct.node,');
        this.access = findPosition(this.document, middle, '!tbaa !18', '!tbaa !'.length);
        const store = findPosition(this.document, middle, 'store ').line;
        this.location = findPosition(this.document, store, '!dbg !', '!dbg !'.length);
        const location = /!dbg (![0-9]+)/.exec(this.document.lineAt(store).text)![1];
        this.locationLine = findPosition(this.document, 0, `${location} = `).line;
    }

    get lineCount(): number {
        return this.document.lineCount;
    }

    /**
     * The milliseconds it takes to answer what VS Code asks for after an edit: the
     * highlights at the cursor and the outline.
     */
    timeEdit(): number {
        const document = this.document;
        return fastest(() => clearCache(document.uri), () => {
            const highlights = highlightProvider.provideDocumentHighlights(document, this.cursor, activeToken) as any[];
            const symbols = symbolProvider.provideDocumentSymbols(document, activeToken) as any[];
            assert.strictEqual(highlights.length, 4, 'A local should be highlighted where it is defined and used');
            assert.strictEqual(symbols.length, this.functionCount + 9, 'The outline should list every definition');
        });
    }

    /**
     * The milliseconds it takes to look up a symbol of each kind for the first time after
     * an edit.
     */
    timeLookups(): number {
        const document = this.document;
        const references = (position: any) =>
            (referenceProvider.provideReferences(document, position, { includeDeclaration: true }, activeToken) as any[]).length;
        return fastest(() => {
            clearCache(document.uri);
            parseDocument(document, activeToken);
        }, () => {
            assert.strictEqual(references(this.local), 2, 'A local should be found in its function');
            assert.strictEqual(references(this.global), this.functionCount + 1, 'A function should be found where it is called');
            assert.strictEqual(references(this.type), this.functionCount + 1, 'A type should be found where it is used');
            assert.strictEqual(references(this.access), 2 * this.functionCount + 1, 'Metadata should be found where it is attached');
            const definition = definitionProvider.provideDefinition(document, this.location, activeToken) as any;
            assert.strictEqual(definition.range.start.line, this.locationLine, 'Numbered metadata should be found where it is defined');
            const edits = renameProvider.provideRenameEdits(document, this.global, 'drain', activeToken) as any;
            assert.strictEqual(edits.get(document.uri).length, this.functionCount + 1, 'A function should be renamed where it is called');
        });
    }
}

describe('LLVM IR Performance Harness', function () {
    // A regression should fail on its timings rather than on the test timeout.
    this.timeout(120_000);

    let small: GeneratedModule;
    let large: GeneratedModule;

    before(() => {
        small = new GeneratedModule(1000);
        large = new GeneratedModule(4000);
    });

    it(`should handle an edit in under ${MAX_EDIT_MICROSECONDS_PER_LINE} µs per line`, () => {
        const microseconds = large.timeEdit() * 1000 / large.lineCount;
        console.log(`[perf] edit: ${microseconds.toFixed(3)} µs per line of ${large.lineCount}`);
        assert.ok(microseconds < MAX_EDIT_MICROSECONDS_PER_LINE,
            `An edit took ${microseconds.toFixed(3)} µs per line`);
    });

    it(`should look up a symbol of each kind in under ${MAX_LOOKUPS_MICROSECONDS_PER_LINE} µs per line`, () => {
        const microseconds = large.timeLookups() * 1000 / large.lineCount;
        console.log(`[perf] lookups: ${microseconds.toFixed(3)} µs per line of ${large.lineCount}`);
        assert.ok(microseconds < MAX_LOOKUPS_MICROSECONDS_PER_LINE,
            `The lookups took ${microseconds.toFixed(3)} µs per line`);
    });

    it('should take time linear in the size of the module', () => {
        const editGrowth = large.timeEdit() / small.timeEdit();
        const lookupGrowth = large.timeLookups() / small.timeLookups();
        console.log(`[perf] with ${(large.lineCount / small.lineCount).toFixed(2)} times the lines: edit ${editGrowth.toFixed(2)}, lookups ${lookupGrowth.toFixed(2)} times as long`);
        assert.ok(editGrowth < MAX_GROWTH_WITH_FOUR_TIMES_THE_LINES, `An edit took ${editGrowth.toFixed(2)} times as long`);
        assert.ok(lookupGrowth < MAX_GROWTH_WITH_FOUR_TIMES_THE_LINES, `The lookups took ${lookupGrowth.toFixed(2)} times as long`);
    });
});
