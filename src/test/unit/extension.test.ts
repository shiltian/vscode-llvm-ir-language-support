/**
 * Unit tests for the extension's activation wiring.
 */

import * as assert from 'assert';
import * as vscode from 'vscode';

import { activate } from '../../extension';
import { parseDocument } from '../../llvmIrParser';

// The extension and the tests must share one vscode mock, so take it from the
// mocked module rather than from ../setup.js.
const vscodeMock = vscode as any;

let documentCounter = 0;

function createMockDocument(content: string): any {
    const lines = content.split('\n');
    return {
        uri: vscodeMock.Uri.parse(`file:///extension_${++documentCounter}_${Date.now()}.ll`),
        languageId: 'llvm-ir',
        version: 1,
        lineAt: (lineOrPosition: number | any) => {
            const lineNumber = typeof lineOrPosition === 'number' ? lineOrPosition : lineOrPosition.line;
            return { lineNumber, text: lines[lineNumber] || '' };
        },
        lineCount: lines.length,
    };
}

describe('Extension', () => {
    const context = { subscriptions: [] as { dispose(): void }[] };

    before(() => activate(context as any));
    after(() => context.subscriptions.forEach(subscription => subscription.dispose()));

    it('should keep the parsed document when a change event has no content changes', () => {
        const doc = createMockDocument('@g = global i32 0');
        const parsed = parseDocument(doc);

        vscodeMock.mockEvents.didChangeTextDocument.fire({ document: doc, contentChanges: [] });
        assert.strictEqual(parseDocument(doc), parsed, 'A dirty-state change should keep the parse');

        vscodeMock.mockEvents.didChangeTextDocument.fire({ document: doc, contentChanges: [{ text: ' ' }] });
        assert.notStrictEqual(parseDocument(doc), parsed, 'A content change should discard the parse');
    });

    it('should discard the parsed document when the document is closed', () => {
        const doc = createMockDocument('@g = global i32 0');
        const parsed = parseDocument(doc);

        vscodeMock.mockEvents.didCloseTextDocument.fire(doc);
        assert.notStrictEqual(parseDocument(doc), parsed, 'Closing a document should discard the parse');
    });
});
