import { type IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';

import { WebSocket, type VerifyClientCallbackAsync } from 'ws';

import { matchesSecret, rawDataByteLength, rawDataToString, type ServerMessage } from './collabProtocol.js';

type SocketRateLimit = { byteTokens: number; messageTokens: number; updatedAt: number };

type SocketState = {
    authToken: string;
    maxBufferedBytes: number;
    maxConnections: number;
    maxSourceConnections: number;
    rateLimitPerSecond: number;
    rateLimitBytesPerSecond: number;
    onMessage: (ws: WebSocket, raw: string) => void;
    onDisconnect: (ws: WebSocket) => void;
    socketLiveness: Map<WebSocket, boolean>;
    socketRateLimits: Map<WebSocket, SocketRateLimit>;
    socketSources: Map<WebSocket, string>;
    sourceConnectionCounts: Map<string, number>;
};

export type SocketRuntimeInput = {
    authToken: string;
    maxBufferedBytes: number;
    maxConnections: number;
    maxSourceConnections: number;
    rateLimitPerSecond: number;
    rateLimitBytesPerSecond: number;
    onMessage: (ws: WebSocket, raw: string) => void;
    onDisconnect: (ws: WebSocket) => void;
};

export type SocketRuntime = {
    verifyClient: VerifyClientCallbackAsync;
    handleProtocols: (protocols: Set<string>) => string | false;
    attachSocket: (ws: WebSocket, request: IncomingMessage) => void;
    sendTo: (ws: WebSocket, msg: ServerMessage) => void;
    runHeartbeat: (clients: Iterable<WebSocket>) => void;
};

function exceedsMessageRate(state: SocketState, ws: WebSocket, byteLength: number): boolean {
    const now = performance.now();
    const rate = state.socketRateLimits.get(ws);
    if (!rate) {
        return true;
    }

    const elapsedMs = Math.max(0, now - rate.updatedAt);
    rate.messageTokens = Math.min(
        state.rateLimitPerSecond,
        rate.messageTokens + (elapsedMs * state.rateLimitPerSecond) / 1_000
    );
    rate.byteTokens = Math.min(
        state.rateLimitBytesPerSecond,
        rate.byteTokens + (elapsedMs * state.rateLimitBytesPerSecond) / 1_000
    );
    rate.updatedAt = now;

    if (rate.messageTokens < 1 || rate.byteTokens < byteLength) {
        return true;
    }

    rate.messageTokens -= 1;
    rate.byteTokens -= byteLength;
    return false;
}

function canAcceptConnection(state: SocketState, source: string): boolean {
    return (
        state.socketSources.size < state.maxConnections &&
        (state.sourceConnectionCounts.get(source) ?? 0) < state.maxSourceConnections
    );
}

function cleanupSocket(state: SocketState, ws: WebSocket): void {
    state.socketLiveness.delete(ws);
    state.socketRateLimits.delete(ws);

    const source = state.socketSources.get(ws);
    if (source) {
        state.socketSources.delete(ws);
        const remaining = (state.sourceConnectionCounts.get(source) ?? 1) - 1;
        if (remaining === 0) {
            state.sourceConnectionCounts.delete(source);
        } else {
            state.sourceConnectionCounts.set(source, remaining);
        }
    }

    state.onDisconnect(ws);
}

function isAuthorized(state: SocketState, protocolHeader: string | string[] | undefined): boolean {
    if (typeof protocolHeader !== 'string') {
        return false;
    }

    const protocols = protocolHeader.split(',').map((value) => value.trim());
    if (protocols.length !== 2 || protocols[0] !== 'sourdaw') {
        return false;
    }

    return matchesSecret(state.authToken, protocols[1]);
}

function createVerifyClient(state: SocketState): VerifyClientCallbackAsync {
    return ({ req }, done) => {
        const source = req.socket.remoteAddress ?? 'unknown';
        if (!isAuthorized(state, req.headers['sec-websocket-protocol'])) {
            done(false, 401, 'Unauthorized');
            return;
        }

        if (!canAcceptConnection(state, source)) {
            done(false, 503, 'Capacity exceeded');
            return;
        }

        done(true);
    };
}

function selectProtocol(protocols: Set<string>): string | false {
    return protocols.has('sourdaw') ? 'sourdaw' : false;
}

function sendTo(state: SocketState, ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) {
        return;
    }

    const payload = JSON.stringify(msg);
    if (ws.bufferedAmount + Buffer.byteLength(payload) > state.maxBufferedBytes) {
        cleanupSocket(state, ws);
        ws.terminate();
        return;
    }

    ws.send(payload);
}

function attachSocket(state: SocketState, ws: WebSocket, request: IncomingMessage): void {
    const source = request.socket.remoteAddress ?? 'unknown';
    state.socketSources.set(ws, source);
    state.sourceConnectionCounts.set(source, (state.sourceConnectionCounts.get(source) ?? 0) + 1);
    state.socketLiveness.set(ws, true);
    state.socketRateLimits.set(ws, {
        byteTokens: state.rateLimitBytesPerSecond,
        messageTokens: state.rateLimitPerSecond,
        updatedAt: performance.now(),
    });

    ws.on('pong', () => {
        state.socketLiveness.set(ws, true);
    });

    ws.on('message', (data) => {
        if (exceedsMessageRate(state, ws, rawDataByteLength(data))) {
            ws.close(1008, 'Message rate exceeded');
            return;
        }

        state.onMessage(ws, rawDataToString(data));
    });

    ws.on('close', () => {
        cleanupSocket(state, ws);
    });

    ws.on('error', () => {
        cleanupSocket(state, ws);
    });
}

function runHeartbeat(state: SocketState, clients: Iterable<WebSocket>): void {
    for (const ws of clients) {
        if (state.socketLiveness.get(ws) === false) {
            state.onDisconnect(ws);
            ws.terminate();
            continue;
        }

        state.socketLiveness.set(ws, false);
        ws.ping();
    }
}

export function createSocketRuntime(input: SocketRuntimeInput): SocketRuntime {
    const state: SocketState = {
        authToken: input.authToken,
        maxBufferedBytes: input.maxBufferedBytes,
        maxConnections: input.maxConnections,
        maxSourceConnections: input.maxSourceConnections,
        rateLimitPerSecond: input.rateLimitPerSecond,
        rateLimitBytesPerSecond: input.rateLimitBytesPerSecond,
        onMessage: input.onMessage,
        onDisconnect: input.onDisconnect,
        socketLiveness: new Map(),
        socketRateLimits: new Map(),
        socketSources: new Map(),
        sourceConnectionCounts: new Map(),
    };

    return {
        verifyClient: createVerifyClient(state),
        handleProtocols: selectProtocol,
        attachSocket: (ws, request) => {
            attachSocket(state, ws, request);
        },
        sendTo: (ws, msg) => {
            sendTo(state, ws, msg);
        },
        runHeartbeat: (clients) => {
            runHeartbeat(state, clients);
        },
    };
}
