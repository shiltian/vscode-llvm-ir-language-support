/**
 * Test setup file - mocks the vscode module before any tests run.
 * This is a CommonJS module that patches require() to mock vscode.
 */

const Module = require('module');

// Store the original require function
const originalRequire = Module.prototype.require;

// Position class
class MockPosition {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }

    isEqual(other) {
        return this.line === other.line && this.character === other.character;
    }

    isBefore(other) {
        if (this.line < other.line) return true;
        if (this.line === other.line && this.character < other.character) return true;
        return false;
    }

    isAfter(other) {
        if (this.line > other.line) return true;
        if (this.line === other.line && this.character > other.character) return true;
        return false;
    }

    translate(lineDelta = 0, characterDelta = 0) {
        return new MockPosition(this.line + lineDelta, this.character + characterDelta);
    }

    with(line, character) {
        return new MockPosition(line ?? this.line, character ?? this.character);
    }
}

// Range class
class MockRange {
    constructor(startOrStartLine, endOrStartCharacter, endLine, endCharacter) {
        if (typeof startOrStartLine === 'number') {
            this.start = new MockPosition(startOrStartLine, endOrStartCharacter);
            this.end = new MockPosition(endLine, endCharacter);
        } else {
            this.start = startOrStartLine;
            this.end = endOrStartCharacter;
        }
    }

    get isEmpty() {
        return this.start.isEqual(this.end);
    }

    get isSingleLine() {
        return this.start.line === this.end.line;
    }

    isEqual(other) {
        return this.start.isEqual(other.start) && this.end.isEqual(other.end);
    }

    contains(positionOrRange) {
        if (positionOrRange.line !== undefined && positionOrRange.character !== undefined && !positionOrRange.start) {
            const pos = positionOrRange;
            if (pos.line < this.start.line || pos.line > this.end.line) return false;
            if (pos.line === this.start.line && pos.character < this.start.character) return false;
            if (pos.line === this.end.line && pos.character > this.end.character) return false;
            return true;
        }
        return this.contains(positionOrRange.start) && this.contains(positionOrRange.end);
    }
}

// Location class
class MockLocation {
    constructor(uri, range) {
        this.uri = uri;
        this.range = range;
    }
}

// DocumentHighlight class
class MockDocumentHighlight {
    constructor(range, kind) {
        this.range = range;
        this.kind = kind;
    }
}

// DocumentSymbol class
class MockDocumentSymbol {
    constructor(name, detail, kind, range, selectionRange) {
        this.name = name;
        this.detail = detail;
        this.kind = kind;
        this.range = range;
        this.selectionRange = selectionRange;
        this.children = [];
    }
}

// TextEdit class
class MockTextEdit {
    constructor(range, newText) {
        this.range = range;
        this.newText = newText;
    }

    static replace(range, newText) {
        return new MockTextEdit(range, newText);
    }
}

// WorkspaceEdit class
class MockWorkspaceEdit {
    constructor() {
        this.edits = new Map();
    }

    set(uri, edits) {
        this.edits.set(uri.toString(), edits);
    }

    get(uri) {
        return this.edits.get(uri.toString()) || [];
    }
}

// MarkdownString class
class MockMarkdownString {
    constructor(value = '') {
        this.value = value;
    }

    appendMarkdown(value) {
        this.value += value;
        return this;
    }

    appendCodeblock(code, language) {
        this.value += '\n```' + language + '\n' + code + '\n```\n';
        return this;
    }
}

// Hover class
class MockHover {
    constructor(contents, range) {
        this.contents = contents;
        this.range = range;
    }
}

// Disposable class
class MockDisposable {
    constructor(callOnDispose = () => {}) {
        this.callOnDispose = callOnDispose;
    }

    dispose() {
        this.callOnDispose();
    }
}

// EventEmitter class
class MockEventEmitter {
    constructor() {
        this.listeners = new Set();
        this.event = (listener) => {
            this.listeners.add(listener);
            return new MockDisposable(() => this.listeners.delete(listener));
        };
    }

    fire(data) {
        for (const listener of [...this.listeners]) {
            listener(data);
        }
    }
}

const didChangeTextDocument = new MockEventEmitter();
const didCloseTextDocument = new MockEventEmitter();
const registerProvider = () => new MockDisposable();

// Mock vscode module
const vscodeMock = {
    Range: MockRange,
    Position: MockPosition,
    Location: MockLocation,
    DocumentHighlight: MockDocumentHighlight,
    DocumentSymbol: MockDocumentSymbol,
    TextEdit: MockTextEdit,
    WorkspaceEdit: MockWorkspaceEdit,
    MarkdownString: MockMarkdownString,
    Hover: MockHover,
    Disposable: MockDisposable,
    EventEmitter: MockEventEmitter,

    languages: {
        registerDefinitionProvider: registerProvider,
        registerReferenceProvider: registerProvider,
        registerDocumentSymbolProvider: registerProvider,
        registerHoverProvider: registerProvider,
        registerRenameProvider: registerProvider,
        registerDocumentHighlightProvider: registerProvider,
    },

    workspace: {
        onDidChangeTextDocument: didChangeTextDocument.event,
        onDidCloseTextDocument: didCloseTextDocument.event,
    },

    // Lets tests fire workspace events.
    mockEvents: { didChangeTextDocument, didCloseTextDocument },

    Uri: {
        file: (fsPath) => ({
            scheme: 'file',
            authority: '',
            path: fsPath,
            query: '',
            fragment: '',
            fsPath,
            toString: () => `file://${fsPath}`,
        }),
        parse: (value) => ({
            scheme: 'file',
            authority: '',
            path: value,
            query: '',
            fragment: '',
            fsPath: value,
            toString: () => value,
        }),
    },

    SymbolKind: {
        File: 0,
        Module: 1,
        Namespace: 2,
        Package: 3,
        Class: 4,
        Method: 5,
        Property: 6,
        Field: 7,
        Constructor: 8,
        Enum: 9,
        Interface: 10,
        Function: 11,
        Variable: 12,
        Constant: 13,
        String: 14,
        Number: 15,
        Boolean: 16,
        Array: 17,
        Object: 18,
        Key: 19,
        Null: 20,
        EnumMember: 21,
        Struct: 22,
        Event: 23,
        Operator: 24,
        TypeParameter: 25,
    },

    DocumentHighlightKind: {
        Text: 0,
        Read: 1,
        Write: 2,
    },
};

// Override require to intercept vscode imports
Module.prototype.require = function(id) {
    if (id === 'vscode') {
        return vscodeMock;
    }
    return originalRequire.apply(this, arguments);
};

// Export the mock for direct use in tests
module.exports = { vscodeMock };

