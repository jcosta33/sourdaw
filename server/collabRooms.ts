import { WebSocket } from 'ws';

import { matchesSecret, parseClientMessage, type ClientMessage, type ServerMessage } from './collabProtocol.js';

type Peer = {
    ws: WebSocket;
    peerId: string;
    sessionId: string;
    name: string;
    isHost: boolean;
};

type Session = {
    id: string;
    peers: Map<string, Peer>;
    hostId: string;
    /**
     * The capability that admits a peer to this room, minted by whoever created
     * the session and carried in the invite. It is what separates knowing a
     * session id from being allowed into the session: without it, the first
     * socket to name an unused id becomes that room's host, and any
     * relay-authenticated client can squat or read a room it was never invited
     * to.
     */
    secret: string;
};

type NonJoinClientMessage = Exclude<ClientMessage, { type: 'join' }>;

type GetVerifiedSessionInput = {
    ws: WebSocket;
    msg: NonJoinClientMessage;
};

type RoomState = {
    maxSessions: number;
    maxPeersPerSession: number;
    sendTo: (ws: WebSocket, msg: ServerMessage) => void;
    sessions: Map<string, Session>;
    peerToSession: Map<WebSocket, Peer>;
};

export type RoomRegistryInput = {
    maxSessions: number;
    maxPeersPerSession: number;
    sendTo: (ws: WebSocket, msg: ServerMessage) => void;
};

export type RoomRegistry = {
    handleMessage(ws: WebSocket, raw: string): void;
    disconnectSocket(ws: WebSocket): void;
};

function getVerifiedSession(state: RoomState, verified: GetVerifiedSessionInput): Session | null {
    const peer = state.peerToSession.get(verified.ws);
    if (!peer) {
        state.sendTo(verified.ws, { type: 'error', message: 'Peer not joined' });
        return null;
    }

    if (peer.peerId !== verified.msg.peerId || peer.sessionId !== verified.msg.sessionId) {
        state.sendTo(verified.ws, { type: 'error', message: 'Peer/session mismatch' });
        return null;
    }

    const session = state.sessions.get(verified.msg.sessionId);
    if (!session) {
        state.sendTo(verified.ws, { type: 'error', message: 'Session not found' });
        return null;
    }

    if (session.peers.get(verified.msg.peerId)?.ws !== verified.ws) {
        state.sendTo(verified.ws, { type: 'error', message: 'Peer not in session' });
        return null;
    }

    return session;
}

function broadcastToOthers(state: RoomState, session: Session, senderPeerId: string, msg: ServerMessage): void {
    for (const [id, peer] of session.peers) {
        if (id !== senderPeerId) {
            state.sendTo(peer.ws, msg);
        }
    }
}

function getPeerList(session: Session): Array<{ id: string; name: string; isHost: boolean }> {
    return Array.from(session.peers.values()).map((peer) => ({
        id: peer.peerId,
        name: peer.name,
        isHost: peer.isHost,
    }));
}

function handleJoin(state: RoomState, ws: WebSocket, msg: Extract<ClientMessage, { type: 'join' }>): void {
    if (state.peerToSession.has(ws)) {
        state.sendTo(ws, { type: 'error', message: 'Peer already joined' });
        return;
    }

    let session = state.sessions.get(msg.sessionId);
    // Ahead of every other check, so a caller holding no capability for this
    // room learns nothing about it — not whether a peer id is taken, not
    // whether it is full.
    if (session && !matchesSecret(session.secret, msg.sessionSecret)) {
        state.sendTo(ws, { type: 'error', message: 'Unauthorized' });
        ws.close(1008, 'Unauthorized');
        return;
    }

    if (session?.peers.has(msg.peerId)) {
        state.sendTo(ws, { type: 'error', message: 'Peer ID already in use' });
        return;
    }

    if (!session && state.sessions.size >= state.maxSessions) {
        state.sendTo(ws, { type: 'error', message: 'Session limit reached' });
        return;
    }

    if (session && session.peers.size >= state.maxPeersPerSession) {
        state.sendTo(ws, { type: 'error', message: 'Session is full' });
        return;
    }

    const isHost = !session;

    if (!session) {
        session = { id: msg.sessionId, peers: new Map(), hostId: msg.peerId, secret: msg.sessionSecret };
        state.sessions.set(msg.sessionId, session);
        console.log(`Session created: ${msg.sessionId}`);
    }

    const peer: Peer = {
        ws,
        peerId: msg.peerId,
        sessionId: msg.sessionId,
        name: msg.name,
        isHost,
    };

    session.peers.set(msg.peerId, peer);
    state.peerToSession.set(ws, peer);

    state.sendTo(ws, {
        type: 'joined',
        peerId: msg.peerId,
        sessionId: msg.sessionId,
        isHost,
        peers: getPeerList(session),
    });

    broadcastToOthers(state, session, msg.peerId, {
        type: 'peer-joined',
        peerId: msg.peerId,
        name: msg.name,
        isHost,
    });

    console.log(`Peer ${msg.name} (${msg.peerId}) joined session ${msg.sessionId} (${session.peers.size} peers)`);
}

function handleLeave(state: RoomState, ws: WebSocket, peerId: string, sessionId: string): void {
    state.peerToSession.delete(ws);
    const session = state.sessions.get(sessionId);
    if (!session) {
        return;
    }

    if (session.peers.get(peerId)?.ws !== ws) {
        return;
    }

    session.peers.delete(peerId);

    if (session.peers.size === 0) {
        state.sessions.delete(sessionId);
        console.log(`Session destroyed: ${sessionId}`);
        return;
    }

    let newHostId: string | null = null;
    if (session.hostId === peerId) {
        const nextPeer = session.peers.values().next().value;
        if (nextPeer) {
            nextPeer.isHost = true;
            session.hostId = nextPeer.peerId;
            newHostId = nextPeer.peerId;
            console.log(`Host transferred to ${nextPeer.name} (${nextPeer.peerId})`);
        }
    }

    broadcastToOthers(state, session, peerId, {
        type: 'peer-left',
        peerId,
        newHostId,
    });

    console.log(`Peer ${peerId} left session ${sessionId} (${session.peers.size} peers remaining)`);
}

function handleAction(state: RoomState, session: Session, msg: Extract<ClientMessage, { type: 'action' }>): void {
    broadcastToOthers(state, session, msg.peerId, {
        type: 'action',
        peerId: msg.peerId,
        action: msg.action,
        timestamp: msg.timestamp,
    });
}

function handleCursor(state: RoomState, session: Session, msg: Extract<ClientMessage, { type: 'cursor' }>): void {
    broadcastToOthers(state, session, msg.peerId, {
        type: 'cursor',
        peerId: msg.peerId,
        cursor: msg.cursor,
    });
}

function handleSyncRequest(
    state: RoomState,
    session: Session,
    msg: Extract<ClientMessage, { type: 'sync-request' }>
): void {
    const host = session.peers.get(session.hostId);
    if (!host || host.ws.readyState !== WebSocket.OPEN) {
        const requester = session.peers.get(msg.peerId);
        if (requester) {
            state.sendTo(requester.ws, { type: 'error', message: 'Session host unavailable' });
        }
        return;
    }

    state.sendTo(host.ws, { type: 'sync-request', peerId: msg.peerId });
}

function handleSyncResponse(
    state: RoomState,
    session: Session,
    msg: Extract<ClientMessage, { type: 'sync-response' }>
): void {
    if (msg.peerId !== session.hostId) {
        const sender = session.peers.get(msg.peerId);
        if (sender) {
            state.sendTo(sender.ws, { type: 'error', message: 'Only the host may send sync responses' });
        }
        return;
    }

    const target = session.peers.get(msg.targetPeerId);
    if (target) {
        state.sendTo(target.ws, { type: 'sync-response', peerId: msg.peerId, state: msg.state });
    }
}

function handleStateUpdate(
    state: RoomState,
    session: Session,
    msg: Extract<ClientMessage, { type: 'state-update' }>
): void {
    broadcastToOthers(state, session, msg.peerId, {
        type: 'state-update',
        peerId: msg.peerId,
        state: msg.state,
    });
}

function handleMessage(state: RoomState, ws: WebSocket, raw: string): void {
    let msg: ClientMessage;
    try {
        const parsed: unknown = JSON.parse(raw);
        const validatedMsg = parseClientMessage(parsed);
        if (validatedMsg === null) {
            state.sendTo(ws, { type: 'error', message: 'Invalid message' });
            return;
        }

        msg = validatedMsg;
    } catch {
        state.sendTo(ws, { type: 'error', message: 'Invalid JSON' });
        return;
    }

    if (msg.type === 'join') {
        handleJoin(state, ws, msg);
        return;
    }

    if (msg.type === 'leave') {
        if (getVerifiedSession(state, { ws, msg }) === null) {
            return;
        }

        handleLeave(state, ws, msg.peerId, msg.sessionId);
        return;
    }

    const session = getVerifiedSession(state, { ws, msg });
    if (session === null) {
        return;
    }

    switch (msg.type) {
        case 'action':
            handleAction(state, session, msg);
            break;
        case 'cursor':
            handleCursor(state, session, msg);
            break;
        case 'sync-request':
            handleSyncRequest(state, session, msg);
            break;
        case 'sync-response':
            handleSyncResponse(state, session, msg);
            break;
        case 'state-update':
            handleStateUpdate(state, session, msg);
            break;
    }
}

function disconnectSocket(state: RoomState, ws: WebSocket): void {
    const peer = state.peerToSession.get(ws);
    if (peer) {
        handleLeave(state, ws, peer.peerId, peer.sessionId);
    }
}

export function createRoomRegistry(input: RoomRegistryInput): RoomRegistry {
    const state: RoomState = {
        maxSessions: input.maxSessions,
        maxPeersPerSession: input.maxPeersPerSession,
        sendTo: input.sendTo,
        sessions: new Map(),
        peerToSession: new Map(),
    };

    return {
        handleMessage: (ws, raw) => {
            handleMessage(state, ws, raw);
        },
        disconnectSocket: (ws) => {
            disconnectSocket(state, ws);
        },
    };
}
