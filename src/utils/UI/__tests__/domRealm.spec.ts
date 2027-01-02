import { describe, expect, it } from 'vitest';

import {
    isDocumentLike,
    isDomElement,
    isDomNode,
    isHtmlAnchorElement,
    isHtmlButtonElement,
    isHtmlCanvasElement,
    isHtmlElement,
    isHtmlInputElement,
    isHtmlSelectElement,
    isHtmlTextAreaElement,
    isWindowLike,
} from '../domRealm';

class ForeignNode {
    ownerDocument: ForeignDocument | null = null;
}

class ForeignElement extends ForeignNode {}

class ForeignHTMLElement extends ForeignElement {}

class ForeignHTMLButtonElement extends ForeignHTMLElement {}

class ForeignHTMLInputElement extends ForeignHTMLElement {}

class ForeignHTMLTextAreaElement extends ForeignHTMLElement {}

class ForeignHTMLSelectElement extends ForeignHTMLElement {}

class ForeignHTMLAnchorElement extends ForeignHTMLElement {}

class ForeignHTMLCanvasElement extends ForeignHTMLElement {}

class ForeignDocument extends ForeignNode {
    defaultView: ForeignWindow | null = null;
}

class ForeignWindow {
    readonly Window = ForeignWindow;
    readonly Document = ForeignDocument;
    readonly Node = ForeignNode;
    readonly Element = ForeignElement;
    readonly HTMLElement = ForeignHTMLElement;
    readonly HTMLButtonElement = ForeignHTMLButtonElement;
    readonly HTMLInputElement = ForeignHTMLInputElement;
    readonly HTMLTextAreaElement = ForeignHTMLTextAreaElement;
    readonly HTMLSelectElement = ForeignHTMLSelectElement;
    readonly HTMLAnchorElement = ForeignHTMLAnchorElement;
    readonly HTMLCanvasElement = ForeignHTMLCanvasElement;
    readonly document: ForeignDocument;
    readonly window: ForeignWindow = this;

    constructor() {
        this.document = new ForeignDocument();
        this.document.defaultView = this;
    }
}

function withOwner<T extends ForeignNode>(node: T, ownerDocument: ForeignDocument): T {
    node.ownerDocument = ownerDocument;
    return node;
}

describe('domRealm cross-realm guards', () => {
    it('recognizes DOM nodes, elements, document, and window from the main realm', () => {
        const div = document.createElement('div');
        const button = document.createElement('button');
        const input = document.createElement('input');
        const textarea = document.createElement('textarea');
        const select = document.createElement('select');
        const anchor = document.createElement('a');
        const canvas = document.createElement('canvas');
        const text = document.createTextNode('hello');

        expect(isDomNode(text)).toBe(true);
        expect(isDomElement(text)).toBe(false);
        expect(isDomElement(div)).toBe(true);
        expect(isHtmlElement(div)).toBe(true);
        expect(isHtmlButtonElement(button)).toBe(true);
        expect(isHtmlInputElement(input)).toBe(true);
        expect(isHtmlTextAreaElement(textarea)).toBe(true);
        expect(isHtmlSelectElement(select)).toBe(true);
        expect(isHtmlAnchorElement(anchor)).toBe(true);
        expect(isHtmlCanvasElement(canvas)).toBe(true);
        expect(isDocumentLike(document)).toBe(true);
        expect(isWindowLike(window)).toBe(true);

        expect(isHtmlButtonElement(input)).toBe(false);
        expect(isHtmlInputElement(button)).toBe(false);
    });

    it('recognizes elements, document, and window from a simulated foreign realm', () => {
        const foreignWindow = new ForeignWindow();
        const foreignDoc = foreignWindow.document;

        const node = withOwner(new ForeignNode(), foreignDoc);
        const element = withOwner(new ForeignElement(), foreignDoc);
        const htmlElement = withOwner(new ForeignHTMLElement(), foreignDoc);
        const button = withOwner(new ForeignHTMLButtonElement(), foreignDoc);
        const input = withOwner(new ForeignHTMLInputElement(), foreignDoc);
        const textarea = withOwner(new ForeignHTMLTextAreaElement(), foreignDoc);
        const select = withOwner(new ForeignHTMLSelectElement(), foreignDoc);
        const anchor = withOwner(new ForeignHTMLAnchorElement(), foreignDoc);
        const canvas = withOwner(new ForeignHTMLCanvasElement(), foreignDoc);

        expect(isDomNode(node)).toBe(true);
        expect(isDomElement(node)).toBe(false);
        expect(isDomElement(element)).toBe(true);
        expect(isHtmlElement(element)).toBe(false);
        expect(isHtmlElement(htmlElement)).toBe(true);
        expect(isHtmlElement(button)).toBe(true);
        expect(isHtmlButtonElement(button)).toBe(true);
        expect(isHtmlInputElement(input)).toBe(true);
        expect(isHtmlTextAreaElement(textarea)).toBe(true);
        expect(isHtmlSelectElement(select)).toBe(true);
        expect(isHtmlAnchorElement(anchor)).toBe(true);
        expect(isHtmlCanvasElement(canvas)).toBe(true);
        expect(isDocumentLike(foreignDoc)).toBe(true);
        expect(isDomNode(foreignDoc)).toBe(true);
        expect(isWindowLike(foreignWindow)).toBe(true);

        expect(isHtmlButtonElement(input)).toBe(false);
        expect(isHtmlCanvasElement(button)).toBe(false);
    });

    it('rejects primitives, nullish values, and plain objects', () => {
        for (const nonDom of [null, undefined, 0, '', 'div', true, {}, [], () => undefined, { ownerDocument: null }]) {
            expect(isDomNode(nonDom)).toBe(false);
            expect(isDomElement(nonDom)).toBe(false);
            expect(isHtmlElement(nonDom)).toBe(false);
            expect(isHtmlButtonElement(nonDom)).toBe(false);
            expect(isHtmlInputElement(nonDom)).toBe(false);
            expect(isHtmlTextAreaElement(nonDom)).toBe(false);
            expect(isHtmlSelectElement(nonDom)).toBe(false);
            expect(isHtmlAnchorElement(nonDom)).toBe(false);
            expect(isHtmlCanvasElement(nonDom)).toBe(false);
            expect(isDocumentLike(nonDom)).toBe(false);
            expect(isWindowLike(nonDom)).toBe(false);
        }
    });
});
