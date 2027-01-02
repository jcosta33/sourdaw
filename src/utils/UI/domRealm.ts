type Constructor<Target> = abstract new (...args: never[]) => Target;

function resolveRealmWindow(value: object): unknown {
    const ownerDoc: unknown = Reflect.get(value, 'ownerDocument');
    if (typeof ownerDoc === 'object' && ownerDoc !== null) {
        const defaultView: unknown = Reflect.get(ownerDoc, 'defaultView');
        if (typeof defaultView === 'object' && defaultView !== null) {
            return defaultView;
        }
    }
    const defaultView: unknown = Reflect.get(value, 'defaultView');
    if (typeof defaultView === 'object' && defaultView !== null) {
        return defaultView;
    }
    return globalThis;
}

function isInstanceOfRealmConstructor<Target>(
    value: unknown,
    constructorName: string,
    fallbackConstructor: Constructor<Target> | undefined
): value is Target {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const realm = resolveRealmWindow(value);
    const realmCtor: unknown =
        typeof realm === 'object' && realm !== null ? Reflect.get(realm, constructorName) : undefined;
    if (typeof realmCtor === 'function') {
        return value instanceof realmCtor;
    }
    if (typeof fallbackConstructor === 'function') {
        return value instanceof fallbackConstructor;
    }
    return false;
}

/** Cross-realm `Node` guard for DOM nodes from either the main window or a detached child window. */
export function isDomNode(value: unknown): value is Node {
    return isInstanceOfRealmConstructor(value, 'Node', typeof Node === 'function' ? Node : undefined);
}

/** Cross-realm `Element` guard. */
export function isDomElement(value: unknown): value is Element {
    return isInstanceOfRealmConstructor(value, 'Element', typeof Element === 'function' ? Element : undefined);
}

/** Cross-realm `HTMLElement` guard. */
export function isHtmlElement(value: unknown): value is HTMLElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLElement',
        typeof HTMLElement === 'function' ? HTMLElement : undefined
    );
}

/** Cross-realm `HTMLButtonElement` guard. */
export function isHtmlButtonElement(value: unknown): value is HTMLButtonElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLButtonElement',
        typeof HTMLButtonElement === 'function' ? HTMLButtonElement : undefined
    );
}

/** Cross-realm `HTMLInputElement` guard. */
export function isHtmlInputElement(value: unknown): value is HTMLInputElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLInputElement',
        typeof HTMLInputElement === 'function' ? HTMLInputElement : undefined
    );
}

/** Cross-realm `HTMLTextAreaElement` guard. */
export function isHtmlTextAreaElement(value: unknown): value is HTMLTextAreaElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLTextAreaElement',
        typeof HTMLTextAreaElement === 'function' ? HTMLTextAreaElement : undefined
    );
}

/** Cross-realm `HTMLSelectElement` guard. */
export function isHtmlSelectElement(value: unknown): value is HTMLSelectElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLSelectElement',
        typeof HTMLSelectElement === 'function' ? HTMLSelectElement : undefined
    );
}

/** Cross-realm `HTMLAnchorElement` guard. */
export function isHtmlAnchorElement(value: unknown): value is HTMLAnchorElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLAnchorElement',
        typeof HTMLAnchorElement === 'function' ? HTMLAnchorElement : undefined
    );
}

/** Cross-realm `HTMLCanvasElement` guard. */
export function isHtmlCanvasElement(value: unknown): value is HTMLCanvasElement {
    return isInstanceOfRealmConstructor(
        value,
        'HTMLCanvasElement',
        typeof HTMLCanvasElement === 'function' ? HTMLCanvasElement : undefined
    );
}

/** Cross-realm `Window` guard. */
export function isWindowLike(value: unknown): value is Window {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (typeof Window === 'function' && value instanceof Window) {
        return true;
    }
    const realmWindow: unknown = Reflect.get(value, 'Window');
    if (typeof realmWindow === 'function' && value instanceof realmWindow) {
        return true;
    }
    const doc: unknown = Reflect.get(value, 'document');
    return Reflect.get(value, 'window') === value && typeof doc === 'object' && doc !== null;
}

/** Cross-realm `Document` guard. */
export function isDocumentLike(value: unknown): value is Document {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (typeof Document === 'function' && value instanceof Document) {
        return true;
    }
    const defaultView: unknown = Reflect.get(value, 'defaultView');
    if (typeof defaultView === 'object' && defaultView !== null) {
        const realmDocument: unknown = Reflect.get(defaultView, 'Document');
        if (typeof realmDocument === 'function' && value instanceof realmDocument) {
            return true;
        }
    }
    return false;
}
