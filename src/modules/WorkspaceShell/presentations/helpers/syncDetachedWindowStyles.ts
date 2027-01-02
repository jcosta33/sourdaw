import { isDomElement } from '#/utils/UI/domRealm';

const REQUIRED_BODY_CLASSES = ['h-full', 'w-full', 'overflow-hidden', 'bg-surface-app', 'text-foreground'] as const;

function syncOptionalAttribute(source: Element, target: Element, name: string): void {
    const value = source.getAttribute(name);
    if (value === null) {
        target.removeAttribute(name);
        return;
    }
    target.setAttribute(name, value);
}

function syncRootAttributes(sourceRoot: HTMLElement, targetRoot: HTMLElement): void {
    syncOptionalAttribute(sourceRoot, targetRoot, 'lang');
    syncOptionalAttribute(sourceRoot, targetRoot, 'dir');
    targetRoot.className = sourceRoot.className;
    targetRoot.style.cssText = sourceRoot.style.cssText;

    for (const attr of [...targetRoot.attributes]) {
        if (attr.name.startsWith('data-') && !sourceRoot.hasAttribute(attr.name)) {
            targetRoot.removeAttribute(attr.name);
        }
    }
    for (const attr of [...sourceRoot.attributes]) {
        if (attr.name.startsWith('data-')) {
            targetRoot.setAttribute(attr.name, attr.value);
        }
    }
}

function syncBodyClasses(sourceBody: HTMLElement | null, targetBody: HTMLElement | null): void {
    if (targetBody === null) {
        return;
    }
    const tokens = new Set<string>();
    if (sourceBody !== null) {
        for (const token of sourceBody.className.split(/\s+/u)) {
            if (token.length > 0) {
                tokens.add(token);
            }
        }
    }
    for (const required of REQUIRED_BODY_CLASSES) {
        tokens.add(required);
    }
    targetBody.className = [...tokens].join(' ');
}

function mirrorStylesheetLink(node: Element, targetDoc: Document, targetHead: HTMLHeadElement): void {
    const rel = node.getAttribute('rel') ?? '';
    if (rel.toLowerCase() !== 'stylesheet') {
        return;
    }
    const resolvedHref: unknown = Reflect.get(node, 'href');
    const href =
        typeof resolvedHref === 'string' && resolvedHref.length > 0 ? resolvedHref : (node.getAttribute('href') ?? '');
    if (href.length === 0) {
        return;
    }
    const link = targetDoc.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    const media = node.getAttribute('media');
    if (media !== null) {
        link.media = media;
    }
    const crossOrigin = node.getAttribute('crossorigin');
    if (crossOrigin !== null) {
        link.crossOrigin = crossOrigin;
    }
    targetHead.appendChild(link);
}

function mirrorStyleElement(node: Element, targetDoc: Document, targetHead: HTMLHeadElement): void {
    const style = targetDoc.createElement('style');
    const media = node.getAttribute('media');
    if (media !== null) {
        style.media = media;
    }
    style.textContent = node.textContent;
    targetHead.appendChild(style);
}

function mirrorHeadElement(node: Node, targetDoc: Document, targetHead: HTMLHeadElement): void {
    if (!isDomElement(node)) {
        return;
    }
    const tagName = node.tagName.toLowerCase();
    if (tagName === 'link') {
        mirrorStylesheetLink(node, targetDoc, targetHead);
        return;
    }
    if (tagName === 'style') {
        mirrorStyleElement(node, targetDoc, targetHead);
    }
}

function ensureDetachedBaseHref(sourceDoc: Document, targetDoc: Document): void {
    const baseUri = sourceDoc.baseURI;
    if (baseUri.length === 0 || targetDoc.head.querySelector('base') !== null) {
        return;
    }
    const base = targetDoc.createElement('base');
    base.href = baseUri;
    targetDoc.head.prepend(base);
}

/**
 * Mirror theme attributes, inline CSS custom properties, and stylesheet tags
 * from the main document into a detached child window document and keep them
 * live-synced until `dispose` runs.
 */
export function syncDetachedWindowStyles(sourceDoc: Document, targetDoc: Document): () => void {
    const sourceRoot = sourceDoc.documentElement;
    const targetRoot = targetDoc.documentElement;
    syncRootAttributes(sourceRoot, targetRoot);
    syncBodyClasses(sourceDoc.body, targetDoc.body);
    ensureDetachedBaseHref(sourceDoc, targetDoc);

    const sourceHead = sourceDoc.head;
    const targetHead = targetDoc.head;
    for (const child of [...sourceHead.children]) {
        mirrorHeadElement(child, targetDoc, targetHead);
    }

    if (typeof MutationObserver !== 'function') {
        return () => undefined;
    }

    const rootObserver = new MutationObserver(() => {
        syncRootAttributes(sourceRoot, targetRoot);
    });
    rootObserver.observe(sourceRoot, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'lang', 'dir'],
    });

    const headObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const addedNode of mutation.addedNodes) {
                mirrorHeadElement(addedNode, targetDoc, targetHead);
            }
        }
    });
    headObserver.observe(sourceHead, { childList: true });

    return () => {
        rootObserver.disconnect();
        headObserver.disconnect();
    };
}
