import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Plugin, ResolvedConfig } from 'vite';

const VITE_CLIENT_ENTRY = path
    .resolve(path.dirname(fileURLToPath(import.meta.resolve('vite/package.json'))), 'dist/client/client.mjs')
    .replaceAll('\\', '/');

type ClientWsConfig = Exclude<ResolvedConfig['server']['ws'], false>;

function wsConfigOf(config: ResolvedConfig): ClientWsConfig | undefined {
    return typeof config.server.ws === 'object' ? config.server.ws : undefined;
}

function wsBasePort(config: ResolvedConfig, port: string | number): string | number {
    if (port || !config.server.middlewareMode || wsConfigOf(config)?.server) {
        return port;
    }
    return 24678;
}

function hmrBase(config: ResolvedConfig): string {
    const wsPath = wsConfigOf(config)?.path;
    return wsPath ? path.posix.join(config.base, wsPath) : config.base;
}

function overlayEnabled(config: ResolvedConfig): boolean {
    return typeof config.server.hmr === 'object' ? config.server.hmr.overlay !== false : true;
}

function clientConstantsSource(config: ResolvedConfig): string {
    const wsConfig = wsConfigOf(config);
    const port = wsConfig?.clientPort || wsConfig?.port || '';
    return `const wsToken = ${JSON.stringify(config.webSocketToken)};
const wsProtocol = ${JSON.stringify(wsConfig?.protocol || '')};
const wsHostname = ${JSON.stringify(wsConfig?.host || '')};
const wsPort = ${JSON.stringify(wsBasePort(config, port))};
const wsBase = ${JSON.stringify(hmrBase(config))};
const pingIntervalMs = ${JSON.stringify(wsConfig?.timeout || 30_000)};
const enableOverlay = ${JSON.stringify(overlayEnabled(config))};
const cspNonce = ${JSON.stringify(config.html?.cspNonce || '')};
const hasDocument = typeof document !== "undefined";
const { customElements } = globalThis;
const HTMLElementBase = typeof HTMLElement === "undefined" ? class {} : HTMLElement;

`;
}

function clientSocketSource(): string {
    return `
const customListeners = new Map();
const dataMap = new Map();
const disposeMap = new Map();
const pruneMap = new Map();
const ctxToListeners = new Map();

async function notifyListeners(event, data) {
    const cbs = customListeners.get(event);
    if (cbs) await Promise.allSettled([...cbs].map((cb) => cb(data)));
}

let socket;
let pingTimer;
let isOpened = false;
const pendingOutbound = [];
const maxBufferedOutbound = 100;
const importMetaUrl = new URL(import.meta.url);
const socketProtocol = wsProtocol || (importMetaUrl.protocol === "https:" ? "wss" : "ws");
const socketHost = (wsHostname || importMetaUrl.hostname) + ":" + (wsPort || importMetaUrl.port) + wsBase;
const socketUrl = socketProtocol + "://" + socketHost + "?token=" + encodeURIComponent(wsToken);

function sendPayload(payload) {
    const encoded = JSON.stringify(payload);
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(encoded);
        return;
    }
    if (pendingOutbound.length < maxBufferedOutbound) pendingOutbound.push(encoded);
}

function flushOutbound() {
    while (pendingOutbound.length > 0 && socket && socket.readyState === WebSocket.OPEN) {
        socket.send(pendingOutbound.shift());
    }
}

socket = new WebSocket(socketUrl, "vite-hmr");
socket.addEventListener("open", () => {
    isOpened = true;
    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
    }, pingIntervalMs);
    flushOutbound();
    void notifyListeners("vite:ws:connect", { webSocket: socket });
});
let handleQueue = Promise.resolve();
socket.addEventListener("message", (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    handleQueue = handleQueue.then(() => handleMessage(payload)).catch(() => {});
});
socket.addEventListener("close", () => {
    clearInterval(pingTimer);
    if (!isOpened) return;
    isOpened = false;
    // Immutable documents notify disconnect listeners but never poll or reload.
    void notifyListeners("vite:ws:disconnect", { webSocket: socket });
});
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => clearInterval(pingTimer));
}

`;
}

function clientOverlaySource(): string {
    return `
const overlayTag = "vite-error-overlay";
class ErrorOverlay extends HTMLElementBase {
    constructor(error) {
        super();
        if (typeof this.attachShadow === "function" && hasDocument) {
            const root = this.attachShadow({ mode: "open" });
            const style = document.createElement("style");
            style.textContent = ":host{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.66);display:flex;align-items:center;justify-content:center}pre{background:#fff;color:#213547;padding:24px;border-radius:6px;max-width:80vw;max-height:80vh;overflow:auto;white-space:pre-wrap}";
            const pre = document.createElement("pre");
            root.append(style, pre);
        }
        if (typeof this.addEventListener === "function") {
            this.addEventListener("click", () => {
                if (typeof this.remove === "function") this.remove();
            });
        }
        if (error !== undefined) this.error = error;
    }
    set error(err) {
        if (!this.shadowRoot) return;
        const pre = this.shadowRoot.querySelector("pre");
        if (pre) pre.textContent = (err && (err.message + "\\n" + (err.stack || ""))) || String(err);
    }
}
if (customElements && typeof HTMLElement !== "undefined" && !customElements.get(overlayTag)) {
    customElements.define(overlayTag, ErrorOverlay);
}
const RegisteredErrorOverlay = (customElements && customElements.get(overlayTag)) || ErrorOverlay;

function clearOverlay() {
    if (!hasDocument) return;
    document.querySelectorAll(overlayTag).forEach((el) => el.remove());
}
function showOverlay(err) {
    if (!hasDocument || !enableOverlay || !customElements) return;
    clearOverlay();
    const el = new RegisteredErrorOverlay(err);
    document.body.appendChild(el);
}

async function handleMessage(payload) {
    switch (payload.type) {
        case "connected":
            console.debug("[vite] connected.");
            break;
        case "custom":
            await notifyListeners(payload.event, payload.data);
            break;
        case "error":
            await notifyListeners("vite:error", payload);
            showOverlay(payload.err);
            break;
        default:
            break;
    }
}

`;
}

function clientStyleSource(): string {
    return `
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if (hasDocument) {
    document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
        sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
    });
    document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
        linkSheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
    });
}
let lastInsertedStyle;
function updateStyle(id, content) {
    if (!hasDocument || linkSheetsMap.has(id)) return;
    let style = sheetsMap.get(id);
    if (!style) {
        style = document.createElement("style");
        style.setAttribute("type", "text/css");
        style.setAttribute("data-vite-dev-id", id);
        style.textContent = content;
        if (cspNonce) style.setAttribute("nonce", cspNonce);
        if (!lastInsertedStyle) {
            document.head.appendChild(style);
            setTimeout(() => { lastInsertedStyle = void 0; }, 0);
        } else lastInsertedStyle.insertAdjacentElement("afterend", style);
        lastInsertedStyle = style;
    } else if (style.textContent !== content) style.textContent = content;
    sheetsMap.set(id, style);
}
function removeStyle(id) {
    if (!hasDocument) return;
    if (linkSheetsMap.has(id)) {
        document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id="' + CSS.escape(id) + '"]').forEach((el) => el.remove());
        linkSheetsMap.delete(id);
    }
    const style = sheetsMap.get(id);
    if (style && style.parentNode) {
        style.parentNode.removeChild(style);
        sheetsMap.delete(id);
    }
}

`;
}

function clientHotSource(): string {
    return `
class HotContext {
    constructor(ownerPath) {
        this.ownerPath = ownerPath;
        if (!dataMap.has(ownerPath)) dataMap.set(ownerPath, {});
        const stale = ctxToListeners.get(ownerPath);
        if (stale) {
            for (const [event, cbs] of stale) {
                const set = customListeners.get(event);
                if (set) for (const cb of cbs) set.delete(cb);
            }
        }
        this.newListeners = new Map();
        ctxToListeners.set(ownerPath, this.newListeners);
    }
    get data() { return dataMap.get(this.ownerPath); }
    accept() {}
    acceptExports() {}
    acceptDeps() {}
    dispose(cb) { disposeMap.set(this.ownerPath, cb); }
    prune(cb) { pruneMap.set(this.ownerPath, cb); }
    decline() {}
    invalidate(message) {
        const payload = { path: this.ownerPath, message, firstInvalidatedBy: this.ownerPath };
        void notifyListeners("vite:invalidate", payload);
        sendPayload({ type: "custom", event: "vite:invalidate", data: payload });
    }
    on(event, cb) {
        if (!customListeners.has(event)) customListeners.set(event, new Set());
        customListeners.get(event).add(cb);
        if (!this.newListeners.has(event)) this.newListeners.set(event, new Set());
        this.newListeners.get(event).add(cb);
    }
    off(event, cb) {
        customListeners.get(event)?.delete(cb);
        this.newListeners.get(event)?.delete(cb);
    }
    send(event, data) { sendPayload({ type: "custom", event, data }); }
}
function createHotContext(ownerPath) { return new HotContext(ownerPath); }
function injectQuery(url, queryToInject) {
    if (url[0] !== "." && url[0] !== "/") return url;
    const pathname = url.replace(/[?#].*$/, "");
    const { search, hash } = new URL(url, importMetaUrl);
    return pathname + "?" + queryToInject + (search ? "&" + search.slice(1) : "") + (hash || "");
}
export { ErrorOverlay, createHotContext, injectQuery, removeStyle, updateStyle };
`;
}

function buildImmutableClientSource(config: ResolvedConfig): string {
    return (
        clientConstantsSource(config) +
        clientSocketSource() +
        clientOverlaySource() +
        clientStyleSource() +
        clientHotSource()
    );
}

/**
 * With `server.hmr: false`, Vite's stock client still polls and reloads the page
 * when its WebSocket closes. Sourdaw's E2E acceptance documents must survive an
 * editor-socket disconnect, so this plugin replaces the Vite client module via
 * Vite's `load` hook (leaving Vite's installed files untouched) with an
 * immutable client that keeps CSS, custom-message, error-overlay, and
 * `import.meta.hot` event contracts without polling or reloading.
 */
export function sourdawImmutableHmrClientPlugin(): Plugin {
    let active = false;
    let resolvedConfig: ResolvedConfig | undefined;

    return {
        name: 'sourdaw-immutable-hmr-client',
        apply: 'serve',
        configResolved(config) {
            active =
                config.command === 'serve' && config.server.hmr === false && config.experimental.bundledDev !== true;
            resolvedConfig = config;
        },
        load(id) {
            if (!active || !resolvedConfig) {
                return null;
            }
            const cleanId = id.split('?')[0]?.split('#')[0]?.replaceAll('\\', '/');
            if (cleanId !== VITE_CLIENT_ENTRY) {
                return null;
            }
            return buildImmutableClientSource(resolvedConfig);
        },
    };
}
