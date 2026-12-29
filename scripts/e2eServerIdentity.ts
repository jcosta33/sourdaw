import { sameCheckoutRoot } from './guardRecoveryProof.ts';

import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Lane-scoped browser verification. Two agent lanes share one machine, so a
 * dev server pinned to one fixed port lets lane A's e2e silently verify lane
 * B's server. The pieces here bind a run to its own checkout: an env-driven
 * port (so each lane claims a distinct one), and a serving-checkout marker
 * asserted before any existing server is reused. Kept free of any dependency
 * beyond node builtins: the dev-server and Playwright configuration, the e2e
 * global setup and the agent UI commands all import it, and those commands run
 * under Node type stripping without a bundler.
 */

export const SOURDAW_E2E_PORT_ENV = 'SOURDAW_E2E_PORT';

/** Preserves the human default: no env var means today's port. */
export const DEFAULT_E2E_PORT = 5173;

const MIN_E2E_PORT = 1024;
const MAX_E2E_PORT = 65535;

/**
 * Resolve the e2e dev-server port from `SOURDAW_E2E_PORT`. Unset (or empty,
 * as shells leave it after `export VAR=`) keeps the default 5173; any other
 * value must be an integer in 1024–65535 or the run refuses to start rather
 * than bind an unintended port.
 */
export function resolveE2ePort(rawPort: string | undefined): number {
    if (rawPort === undefined || rawPort === '') {
        return DEFAULT_E2E_PORT;
    }
    if (!/^\d+$/.test(rawPort)) {
        throw new Error(
            `${SOURDAW_E2E_PORT_ENV} must be an integer between ${MIN_E2E_PORT} and ${MAX_E2E_PORT}, got "${rawPort}"`
        );
    }
    const port = Number(rawPort);
    if (port < MIN_E2E_PORT || port > MAX_E2E_PORT) {
        throw new Error(
            `${SOURDAW_E2E_PORT_ENV} must be an integer between ${MIN_E2E_PORT} and ${MAX_E2E_PORT}, got "${rawPort}"`
        );
    }
    return port;
}

export function e2eOrigin(port: number): string {
    // A hostname can select a separate IPv6 listener after Vite binds IPv4.
    return `http://127.0.0.1:${port}`;
}

/** Response header carrying the serving checkout's absolute vite root. */
export const SOURDAW_E2E_ROOT_HEADER = 'X-Sourdaw-Root';

/**
 * Env var through which the guard hands a recovery proof its per-run token,
 * and the response header the server stamps it on. A leftover e2e server that
 * binds after the unserved-origin check carries no token, so the guard's
 * observation can tell this run's server apart from one it never started.
 */
export const SOURDAW_E2E_RUN_TOKEN_ENV = 'SOURDAW_E2E_RUN_TOKEN';
export const SOURDAW_E2E_RUN_TOKEN_HEADER = 'X-Sourdaw-Run-Token';

/**
 * The identity marker exists only when the dev server runs `--mode e2e`. A
 * human's plain development server and the WebGPU admission proof's server
 * deliberately run without that mode, so they carry no marker and reuse of
 * them stays allowed.
 */
export function isSourdawE2eServeMode(mode: string): boolean {
    return mode === 'e2e';
}

export type RootHeaderMiddleware = (request: IncomingMessage, response: ServerResponse, next: () => void) => void;

/**
 * Dev-server middleware stamping the serving checkout's root on every
 * response. Installed before Vite's own middleware so served bodies carry it
 * too; the value is whatever root the server actually resolved at startup,
 * never the asking client's. The root is percent-encoded because Node
 * rejects HTTP header values above latin1 (U+00FF) with ERR_INVALID_CHAR,
 * and a checkout path such as an accented macOS home directory in its
 * default NFD spelling would make every e2e-mode response throw.
 */
export function createSourdawRootHeaderMiddleware(root: string, runToken?: string): RootHeaderMiddleware {
    return (_request, response, next) => {
        response.setHeader(SOURDAW_E2E_ROOT_HEADER, encodeURIComponent(root));
        if (runToken !== undefined && runToken !== '') {
            response.setHeader(SOURDAW_E2E_RUN_TOKEN_HEADER, runToken);
        }
        next();
    };
}

/**
 * Inverse of the stamp's percent-encoding. A malformed escape passes through
 * verbatim: the value only feeds the identity comparison and its mismatch
 * message, so an unparseable marker must surface there, not crash the probe.
 */
function decodeSourdawRoot(stamped: string): string {
    try {
        return decodeURIComponent(stamped);
    } catch {
        return stamped;
    }
}

export type ServingCheckoutMarker = {
    root: string | null;
    runToken: string | null;
};

/** Read both serving-checkout markers; either is null when the server omits it. */
export async function readServingCheckoutMarker(origin: string): Promise<ServingCheckoutMarker> {
    const response = await fetch(origin);
    const stampedRoot = response.headers.get(SOURDAW_E2E_ROOT_HEADER);
    const runToken = response.headers.get(SOURDAW_E2E_RUN_TOKEN_HEADER);
    await response.body?.cancel();
    return { root: stampedRoot === null ? null : decodeSourdawRoot(stampedRoot), runToken };
}

/** Read the serving checkout's marker, or null when the server carries none. */
export async function readServingCheckoutRoot(origin: string): Promise<string | null> {
    return (await readServingCheckoutMarker(origin)).root;
}

export async function originAnswers(origin: string): Promise<boolean> {
    try {
        await fetch(origin);
        return true;
    } catch {
        return false;
    }
}

/**
 * Assert that the server at `origin` belongs to `expectedRoot` before this
 * run reuses it. A marker naming a different checkout aborts with both roots
 * and the origin, naming the port. A missing marker passes outside recovery:
 * only e2e-mode servers carry one.
 */
export async function assertServingCheckoutIdentity(origin: string, expectedRoot: string): Promise<void> {
    let servingRoot: string | null;
    try {
        servingRoot = await readServingCheckoutRoot(origin);
    } catch (error) {
        throw new Error(`Cannot verify the serving checkout: no server answered at ${origin}.`, { cause: error });
    }
    if (servingRoot !== null && !sameCheckoutRoot(servingRoot, expectedRoot)) {
        throw new Error(
            `Refusing to reuse a dev server from another checkout: ${origin} serves ${servingRoot}, but this browser verification runs from ${expectedRoot}. ` +
                `Stop that server or set ${SOURDAW_E2E_PORT_ENV} to a lane-unique port.`
        );
    }
}

/**
 * A built shard run (CI together with `E2E_SPECS`) already owns an e2e build and preview. No CI workflow
 * sets `E2E_SPECS` now that pull requests run no end-to-end tests; the mode remains supported.
 */
export function isBuiltE2eShardRun(environment: Partial<Pick<NodeJS.ProcessEnv, 'CI' | 'E2E_SPECS'>>): boolean {
    return Boolean(environment.CI) && environment.E2E_SPECS !== undefined;
}
