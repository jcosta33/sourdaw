import {
    createServer as createHttpServer,
    STATUS_CODES,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';

import { WebSocketServer } from 'ws';

import { createSocketRuntime } from './collabConnections.js';
import { createRoomRegistry } from './collabRooms.js';
import { readCollabServerConfig } from './collabServerConfig.js';

const config = readCollabServerConfig();

const roomRegistry = createRoomRegistry({
    maxSessions: config.maxSessions,
    maxPeersPerSession: config.maxPeersPerSession,
    sendTo: (ws, msg) => {
        socketRuntime.sendTo(ws, msg);
    },
});

const socketRuntime = createSocketRuntime({
    authToken: config.authToken,
    maxBufferedBytes: config.maxBufferedBytes,
    maxConnections: config.maxConnections,
    maxSourceConnections: config.maxSourceConnections,
    rateLimitPerSecond: config.rateLimitPerSecond,
    rateLimitBytesPerSecond: config.rateLimitBytesPerSecond,
    onMessage: (ws, raw) => {
        roomRegistry.handleMessage(ws, raw);
    },
    onDisconnect: (ws) => {
        roomRegistry.disconnectSocket(ws);
    },
});

const UPGRADE_REQUIRED_BODY = STATUS_CODES[426] ?? 'Upgrade Required';

/**
 * Only the WebSocket upgrade is served. A plain request left unanswered would
 * hold its socket open, so answer it the same way `ws`'s own bundled server
 * does when it owns the port.
 */
function respondUpgradeRequired(_request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(426, {
        'Content-Length': Buffer.byteLength(UPGRADE_REQUIRED_BODY),
        'Content-Type': 'text/plain',
    });
    response.end(UPGRADE_REQUIRED_BODY);
}

let httpServer: Server;
if (config.tls === null) {
    httpServer = createHttpServer(respondUpgradeRequired);
} else {
    httpServer = createHttpsServer(config.tls, respondUpgradeRequired);
}

const wss = new WebSocketServer({
    handleProtocols: socketRuntime.handleProtocols,
    maxPayload: config.maxPayloadBytes,
    server: httpServer,
    verifyClient: socketRuntime.verifyClient,
});

wss.on('connection', (ws, request) => {
    socketRuntime.attachSocket(ws, request);
});

const heartbeat = setInterval(() => {
    socketRuntime.runHeartbeat(wss.clients);
}, config.heartbeatMs);

// `ws` forwards the attached server's `listening` and `error` events onto the
// WebSocketServer, so both stay observed here rather than on `httpServer`.
wss.on('close', () => {
    clearInterval(heartbeat);
});

wss.on('error', (error: NodeJS.ErrnoException) => {
    console.error(`Collaboration server failed to start: ${error.code ?? error.message}`);
    process.exit(1);
});

wss.on('listening', () => {
    console.log(
        `Sourdaw Collaboration Server running on ${config.tls === null ? 'ws' : 'wss'}://${config.host}:${config.port}`
    );
});

httpServer.listen(config.port, config.host);
