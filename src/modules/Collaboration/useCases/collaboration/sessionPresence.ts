import { transportStore } from '#/modules/Transport/stores';

import { type PresenceDelta, sanitizePeerColor, sanitizePeerName } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';

import { type InstalledSessionOwner, type SessionOwnerLiveness, type SessionState } from './sessionContracts';

/**
 * App-lifetime presence observers — deliberately OUTSIDE `sessionState`.
 *
 * Subscribers (the presence overlay hook mounts with the timeline surface,
 * independently of any session, and subscribes exactly once) own their
 * subscription lifetime through the disposer returned by `onPresence`.
 * Session teardown owns session state only: clearing this set in
 * `cleanupSubsystems` silenced presence for every session after the first,
 * because the long-lived subscriber never re-registers.
 */
const presenceListeners = new Set<(data: PresenceDelta) => void>();

const PLAYHEAD_BROADCAST_HZ = 4;

/**
 * Bound and validate the sender-controlled display fields on incoming presence
 * so a hostile peer can't supply an unbounded name string or an arbitrary color
 * value (both rendered in the presence overlay; the color is interpolated into
 * a CSS gradient). Behaviour-preserving for well-formed presence. The same
 * shared bounds apply at every identity ingress — see CollaborationTypes.
 */
function sanitizePresence(data: PresenceDelta): PresenceDelta {
    const name = sanitizePeerName(data.name);
    const color = sanitizePeerColor(data.color);
    if (name === data.name && color === data.color) {
        return data;
    }
    return { ...data, name, color };
}

// -- Playhead broadcast --

function startPlayheadBroadcast(
    installedOwner: InstalledSessionOwner | null,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness
): void {
    if (!liveness.canWrite(installedOwner)) {
        return;
    }
    const owner = installedOwner;
    sessionState.playheadBroadcastInterval = setInterval(() => {
        if (!liveness.canWrite(owner) || !owner.peerManager || owner.peerManager.getConnectedPeerIds().length === 0) {
            return;
        }
        const state = collaborationStore.value;
        if (!state?.localPeerId) {
            return;
        }
        const playheadBeat = transportStore.value?.playheadPosition ?? null;
        // §fix-9 — Playhead-only delta. Omitting the cursor/selection fields
        // (rather than nulling them) lets the receiver's merge preserve the
        // cursor set by the higher-rate cursor-broadcast path, eliminating the
        // 4 Hz presence flicker.
        owner.peerManager.broadcastPresence({
            type: 'presence',
            data: {
                peerId: state.localPeerId,
                name: state.localName,
                color: state.localColor,
                playheadBeat,
            },
        });
    }, 1000 / PLAYHEAD_BROADCAST_HZ);
}

function stopPlayheadBroadcast(sessionState: SessionState): void {
    if (sessionState.playheadBroadcastInterval !== null) {
        clearInterval(sessionState.playheadBroadcastInterval);
        sessionState.playheadBroadcastInterval = null;
    }
}

/** Presence observers and the playhead-only presence broadcast. */
export const sessionPresence = {
    listeners: presenceListeners,
    sanitizePresence,
    startPlayheadBroadcast,
    stopPlayheadBroadcast,
};
