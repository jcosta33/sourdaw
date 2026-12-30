import { type CollaborationState, type PeerId, PEER_COLORS, peerColorForIndex } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';
import { type CollaborationPeer } from '../collaborationQueries';

function generatePeerId(): PeerId {
    return crypto.randomUUID();
}

/** Keep the full UUID rather than a prefix so session ids stay unguessable. */
function generateSessionId(): string {
    return crypto.randomUUID();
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
    const state = collaborationStore.value as CollaborationState;
    return {
        id: state.localPeerId as PeerId,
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
    pickPeerColor,
    getLocalPeerInfo,
};
