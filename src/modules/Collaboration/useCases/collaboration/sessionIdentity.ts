import { bytesToBase64 } from '#/utils/base64';

import { type PeerId, PEER_COLORS, peerColorForIndex } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';
import { type CollaborationPeer } from '../collaborationQueries';

function generatePeerId(): PeerId {
    return crypto.randomUUID();
}

/**
 * The whole UUID, not a prefix of it. A session id names a relay room, and an
 * 8-hex-character one leaves only 32 bits between a stranger and a room that
 * exists — small enough to walk through.
 */
function generateSessionId(): string {
    return crypto.randomUUID();
}

const SESSION_SECRET_BYTES = 16;

/** 128 random bits, base64url so the secret survives a URL-shaped invite. */
function generateSessionSecret(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(SESSION_SECRET_BYTES));
    return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/**
 * Pick a distinct color not already in use. Prefers the curated palette;
 * once all palette entries are taken, falls back to golden-angle HSL slots
 * (peerColorForIndex) so a 9th+ peer gets a unique color instead of
 * colliding onto the host's blue.
 */
function pickPeerColor(excludeColors: string[]): string {
    const used = new Set(excludeColors);
    const fromPalette = PEER_COLORS.find((context) => !used.has(context));
    if (fromPalette) {
        return fromPalette;
    }
    // All palette colors are taken — advance through HSL overflow slots until
    // we find one not already assigned.
    for (let index = PEER_COLORS.length; ; index++) {
        const candidate = peerColorForIndex(index);
        if (!used.has(candidate)) {
            return candidate;
        }
    }
}

function getLocalPeerInfo(): CollaborationPeer {
    const state = collaborationStore.value;
    if (!state) {
        throw new Error('Collaboration session state is unavailable');
    }
    if (state.localPeerId === null) {
        throw new Error('Local collaboration peer is unavailable');
    }
    return {
        id: state.localPeerId,
        name: state.localName,
        color: state.localColor,
        isHost: state.isHost,
        isConnected: true,
        lastSeen: Date.now(),
        latencyMs: null,
        syncHealth: 'converging',
    };
}

/** Peer identity, session identifiers and local peer display facts. */
export const sessionIdentity = {
    generatePeerId,
    generateSessionId,
    generateSessionSecret,
    pickPeerColor,
    getLocalPeerInfo,
};
