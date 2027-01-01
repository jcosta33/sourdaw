const LOCAL_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);
const NETWORK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'ws:', 'wss:']);
const LOCAL_BASE = 'http://localhost/';

export type ProviderHostGuard = {
    /** Every URL a guarded transport was asked to reach on a non-local host, in order. */
    attempts: () => readonly string[];
    restore: () => void;
};

function requestUrl(input: RequestInfo | URL): string {
    if (typeof input === 'string') {
        return input;
    }
    return input instanceof URL ? input.href : input.url;
}

/**
 * Refuses fetch, XMLHttpRequest and WebSocket to every non-local network origin, recording each
 * attempt: no unit or acceptance test may reach a remote host, whatever origin a provider,
 * artifact manifest or user configuration names. Local hosts, non-network schemes and relative
 * URLs pass through to the transport that was installed before the guard.
 */
export function installProviderHostGuard(): ProviderHostGuard {
    const attempts: string[] = [];
    function refusal(url: string): Error | null {
        let parsed: URL;
        try {
            parsed = new URL(url, LOCAL_BASE);
        } catch {
            return null;
        }
        if (!NETWORK_PROTOCOLS.has(parsed.protocol) || LOCAL_HOSTNAMES.has(parsed.hostname)) {
            return null;
        }
        attempts.push(url);
        return new TypeError(`A test reached the remote host ${parsed.host}.`);
    }

    const originalFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
    if (originalFetch !== null) {
        globalThis.fetch = (input, init) => {
            const refused = refusal(requestUrl(input));
            return refused === null ? originalFetch(input, init) : Promise.reject(refused);
        };
    }

    const originalOpen = typeof XMLHttpRequest === 'undefined' ? null : XMLHttpRequest.prototype.open;
    if (originalOpen !== null) {
        XMLHttpRequest.prototype.open = function guardedOpen(this: XMLHttpRequest, ...args: unknown[]) {
            const refused = refusal(String(args[1]));
            if (refused !== null) {
                throw refused;
            }
            Reflect.apply(originalOpen, this, args);
        };
    }

    const OriginalWebSocket = typeof WebSocket === 'undefined' ? null : WebSocket;
    if (OriginalWebSocket !== null) {
        globalThis.WebSocket = new Proxy(OriginalWebSocket, {
            construct(target, args: ConstructorParameters<typeof WebSocket>) {
                const refused = refusal(requestUrl(args[0]));
                if (refused !== null) {
                    throw refused;
                }
                return Reflect.construct(target, args);
            },
        });
    }

    return {
        attempts: () => [...attempts],
        restore: () => {
            if (originalFetch !== null) {
                globalThis.fetch = originalFetch;
            }
            if (originalOpen !== null) {
                XMLHttpRequest.prototype.open = originalOpen;
            }
            if (OriginalWebSocket !== null) {
                globalThis.WebSocket = OriginalWebSocket;
            }
        },
    };
}
