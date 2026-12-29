import { timingSafeEqual } from 'node:crypto';

import type { RawData } from 'ws';

type Cursor = { trackId: string; beat: number };

export type ClientMessage =
    | { type: 'join'; peerId: string; sessionId: string; name: string; sessionSecret: string }
    | { type: 'leave'; peerId: string; sessionId: string }
    | { type: 'action'; peerId: string; sessionId: string; action: unknown; timestamp: number }
    | { type: 'cursor'; peerId: string; sessionId: string; cursor: Cursor }
    | { type: 'sync-request'; peerId: string; sessionId: string }
    | { type: 'sync-response'; peerId: string; sessionId: string; targetPeerId: string; state: unknown }
    | { type: 'state-update'; peerId: string; sessionId: string; state: unknown };

export type ServerMessage =
    | {
          type: 'joined';
          peerId: string;
          sessionId: string;
          isHost: boolean;
          peers: Array<{ id: string; name: string; isHost: boolean }>;
      }
    | { type: 'peer-joined'; peerId: string; name: string; isHost: boolean }
    | { type: 'peer-left'; peerId: string; newHostId: string | null }
    | { type: 'action'; peerId: string; action: unknown; timestamp: number }
    | { type: 'cursor'; peerId: string; cursor: Cursor }
    | { type: 'sync-request'; peerId: string }
    | { type: 'sync-response'; peerId: string; state: unknown }
    | { type: 'state-update'; peerId: string; state: unknown }
    | { type: 'error'; message: string };

type JsonObject = { [key: string]: unknown };

/**
 * Ceiling for every client-supplied identifier, measured in bytes rather than
 * characters so a multi-byte string cannot smuggle past a code-unit count.
 * Identifiers become Map keys, so an unbounded one is memory a client controls.
 */
const MAX_IDENTIFIER_BYTES = 128;

function isJsonObject(value: unknown): value is JsonObject {
    if (typeof value !== 'object') {
        return false;
    }

    if (value === null) {
        return false;
    }

    if (Array.isArray(value)) {
        return false;
    }

    return true;
}

function hasField(objectValue: JsonObject, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(objectValue, key);
}

function getStringField(objectValue: JsonObject, key: string): string | null {
    const value = objectValue[key];
    if (typeof value !== 'string') {
        return null;
    }

    if (value.length === 0) {
        return null;
    }

    return value;
}

function getNumberField(objectValue: JsonObject, key: string): number | null {
    const value = objectValue[key];
    if (typeof value !== 'number') {
        return null;
    }

    if (!Number.isFinite(value)) {
        return null;
    }

    return value;
}

function getIdentifierField(objectValue: JsonObject, key: string): string | null {
    const value = getStringField(objectValue, key);
    if (value === null) {
        return null;
    }

    if (Buffer.byteLength(value) > MAX_IDENTIFIER_BYTES) {
        return null;
    }

    return value;
}

type PeerFields = { peerId: string; sessionId: string };

function getPeerFields(objectValue: JsonObject): PeerFields | null {
    const peerId = getIdentifierField(objectValue, 'peerId');
    if (peerId === null) {
        return null;
    }

    const sessionId = getIdentifierField(objectValue, 'sessionId');
    if (sessionId === null) {
        return null;
    }

    return { peerId, sessionId };
}

function parseCursor(value: unknown): Cursor | null {
    if (!isJsonObject(value)) {
        return null;
    }

    const trackId = getStringField(value, 'trackId');
    if (trackId === null) {
        return null;
    }

    const beat = getNumberField(value, 'beat');
    if (beat === null) {
        return null;
    }

    return { trackId, beat };
}

type MessageParser = (value: JsonObject, peerFields: PeerFields) => ClientMessage | null;

function parseJoinMessage(value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    const name = getIdentifierField(value, 'name');
    if (name === null) {
        return null;
    }

    // No secret, no join — that refusal is also what stops a client from
    // creating a room nobody else could ever be admitted to.
    const sessionSecret = getIdentifierField(value, 'sessionSecret');
    if (sessionSecret === null) {
        return null;
    }

    return { type: 'join', peerId: peerFields.peerId, sessionId: peerFields.sessionId, name, sessionSecret };
}

function parseLeaveMessage(_value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    return { type: 'leave', peerId: peerFields.peerId, sessionId: peerFields.sessionId };
}

function parseActionMessage(value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    const timestamp = getNumberField(value, 'timestamp');
    if (timestamp === null) {
        return null;
    }

    if (!hasField(value, 'action')) {
        return null;
    }

    return {
        type: 'action',
        peerId: peerFields.peerId,
        sessionId: peerFields.sessionId,
        action: value.action,
        timestamp,
    };
}

function parseCursorMessage(value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    const cursor = parseCursor(value.cursor);
    if (cursor === null) {
        return null;
    }

    return { type: 'cursor', peerId: peerFields.peerId, sessionId: peerFields.sessionId, cursor };
}

function parseSyncRequestMessage(_value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    return { type: 'sync-request', peerId: peerFields.peerId, sessionId: peerFields.sessionId };
}

function parseSyncResponseMessage(value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    const targetPeerId = getIdentifierField(value, 'targetPeerId');
    if (targetPeerId === null) {
        return null;
    }

    if (!hasField(value, 'state')) {
        return null;
    }

    return {
        type: 'sync-response',
        peerId: peerFields.peerId,
        sessionId: peerFields.sessionId,
        targetPeerId,
        state: value.state,
    };
}

function parseStateUpdateMessage(value: JsonObject, peerFields: PeerFields): ClientMessage | null {
    if (!hasField(value, 'state')) {
        return null;
    }

    return {
        type: 'state-update',
        peerId: peerFields.peerId,
        sessionId: peerFields.sessionId,
        state: value.state,
    };
}

const messageParsers = new Map<string, MessageParser>([
    ['join', parseJoinMessage],
    ['leave', parseLeaveMessage],
    ['action', parseActionMessage],
    ['cursor', parseCursorMessage],
    ['sync-request', parseSyncRequestMessage],
    ['sync-response', parseSyncResponseMessage],
    ['state-update', parseStateUpdateMessage],
]);

export function parseClientMessage(value: unknown): ClientMessage | null {
    if (!isJsonObject(value)) {
        return null;
    }

    const type = getStringField(value, 'type');
    if (type === null) {
        return null;
    }

    const peerFields = getPeerFields(value);
    if (peerFields === null) {
        return null;
    }

    const parser = messageParsers.get(type);
    if (parser === undefined) {
        return null;
    }

    return parser(value, peerFields);
}

export function matchesSecret(expectedSecret: string, providedSecret: string): boolean {
    const expected = Buffer.from(expectedSecret);
    const provided = Buffer.from(providedSecret);
    return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export function rawDataToString(data: RawData): string {
    if (data instanceof ArrayBuffer) {
        return Buffer.from(data).toString();
    }

    if (Array.isArray(data)) {
        return Buffer.concat(data).toString();
    }

    return data.toString();
}

export function rawDataByteLength(data: RawData): number {
    if (data instanceof ArrayBuffer) {
        return data.byteLength;
    }

    if (Array.isArray(data)) {
        return data.reduce((total, chunk) => total + chunk.byteLength, 0);
    }

    return data.byteLength;
}
