import { PEER_COLORS } from '../../models/CollaborationTypes';
import { type CollaborationPeer, type CollaborationState } from '../../useCases/collaborationQueries';

export type CollaborationStatusDot = 'live' | 'open' | 'work' | 'bad' | 'none';

export type CollaborationPanelStatus = {
    dot: CollaborationStatusDot;
    title: string;
    subtitle: string | null;
};

export type WirePerson = {
    key: string;
    id: string;
    name: string;
    color: string;
    subtitle: string;
    wireVariant: 'live' | 'wait' | 'off';
    statusDot?: CollaborationStatusDot;
    statusLabel?: string;
    isLocal: boolean;
    isHost: boolean;
};

const EXPIRED_ANSWER_ERROR = 'No pending peer connection matches this answer — the invite may have expired';
const EXPIRED_ANSWER_COPY = 'This answer does not match your invite. It may have expired: create a new one.';
const HOST_DEPARTED_PREFIX = 'The session host disconnected';

export function formatCollaborationError(error: string): string {
    if (error === EXPIRED_ANSWER_ERROR) {
        return EXPIRED_ANSWER_COPY;
    }
    return error;
}

export function isGuestConnectionLost(state: CollaborationState): boolean {
    if (!state.isEnabled || state.isHost) {
        return false;
    }
    return state.connectionStatus === 'disconnected' || state.connectionStatus === 'error';
}

export function findHostPeer(state: CollaborationState): CollaborationPeer | undefined {
    return state.peers.find((peer) => peer.isHost);
}

function deriveLostSubtitle(state: CollaborationState): string {
    if (state.error !== null && !state.error.startsWith(HOST_DEPARTED_PREFIX)) {
        return formatCollaborationError(state.error);
    }
    const hostPeer = findHostPeer(state);
    if (hostPeer) {
        return `${hostPeer.name}’s connection is gone and did not come back.`;
    }
    return 'The host’s connection is gone and did not come back.';
}

export function deriveCollaborationStatus(state: CollaborationState): CollaborationPanelStatus {
    if (!state.isEnabled) {
        if (state.connectionStatus === 'error' && state.error === null) {
            return { dot: 'bad', title: 'Connection error', subtitle: null };
        }
        return { dot: 'none', title: 'Just you here', subtitle: 'Not connected to anyone' };
    }
    if (!state.isHost && state.connectionStatus === 'connecting') {
        return { dot: 'work', title: 'Connecting', subtitle: null };
    }
    if (isGuestConnectionLost(state)) {
        return { dot: 'bad', title: 'The session has ended', subtitle: deriveLostSubtitle(state) };
    }
    if (state.isHost && state.peers.length === 0) {
        return { dot: 'open', title: 'Waiting for the answer', subtitle: 'Nobody else is here yet' };
    }
    if (state.peers.some((peer) => !peer.isConnected)) {
        return { dot: 'work', title: 'Connection interrupted', subtitle: null };
    }
    const liveCount = 1 + state.peers.filter((peer) => peer.isConnected).length;
    return { dot: 'live', title: `Live, ${liveCount} people`, subtitle: null };
}

function buildLocalWirePerson(state: CollaborationState): WirePerson {
    let baseName = state.localName;
    if (!baseName) {
        baseName = state.isHost ? 'Host' : 'You';
    }
    const color = state.localColor || PEER_COLORS[0];

    if (!state.isHost && state.connectionStatus === 'connecting') {
        const hostPeer = findHostPeer(state);
        const subtitle = hostPeer ? `Waiting for ${hostPeer.name} to accept` : 'Waiting for the host to accept';
        return {
            key: 'local',
            id: state.localPeerId ?? 'local',
            name: `${baseName} (you)`,
            color,
            subtitle,
            wireVariant: 'wait',
            isLocal: true,
            isHost: false,
        };
    }

    if (isGuestConnectionLost(state)) {
        return {
            key: 'local',
            id: state.localPeerId ?? 'local',
            name: `${baseName} (you)`,
            color,
            subtitle: 'Your copy of the song is intact',
            wireVariant: 'off',
            isLocal: true,
            isHost: false,
        };
    }

    const subtitle = state.isHost
        ? 'Host. Changes everything, branches too'
        : 'Changes everything except branches';
    return {
        key: 'local',
        id: state.localPeerId ?? 'local',
        name: `${baseName} (you)`,
        color,
        subtitle,
        wireVariant: 'live',
        isLocal: true,
        isHost: state.isHost,
    };
}

function buildRemoteWirePerson(peer: CollaborationPeer, state: CollaborationState): WirePerson {
    const base = {
        key: peer.id,
        id: peer.id,
        name: peer.name,
        color: peer.color,
        isLocal: false,
        isHost: peer.isHost,
    };

    if (!state.isHost && state.connectionStatus === 'connecting' && peer.isHost) {
        return { ...base, subtitle: 'Host', wireVariant: 'live' };
    }
    if (isGuestConnectionLost(state)) {
        return {
            ...base,
            subtitle: peer.isHost ? 'Host' : 'Has to leave and join again',
            wireVariant: 'off',
        };
    }
    if (!peer.isConnected) {
        return {
            ...base,
            subtitle: 'May reconnect without help',
            wireVariant: 'wait',
            statusDot: 'work',
            statusLabel: 'Away',
        };
    }
    if (peer.syncHealth === 'diverged' || state.quarantinedPeerIds.includes(peer.id)) {
        return {
            ...base,
            subtitle: 'Has to leave and join again',
            wireVariant: 'off',
            statusDot: 'bad',
            statusLabel: 'Not in step',
        };
    }
    const subtitle = peer.isHost ? 'Host. Changes everything, branches too' : 'Changes everything except branches';
    return { ...base, subtitle, wireVariant: 'live', statusDot: 'live', statusLabel: 'Live' };
}

export function deriveWirePeople(state: CollaborationState): WirePerson[] {
    const localPerson = buildLocalWirePerson(state);
    const remotePeople = state.peers.map((peer) => buildRemoteWirePerson(peer, state));
    if (state.isHost) {
        return [localPerson, ...remotePeople];
    }
    const hostPeople = remotePeople.filter((person) => person.isHost);
    const nonHostPeople = remotePeople.filter((person) => !person.isHost);
    return [...hostPeople, localPerson, ...nonHostPeople];
}

export function deriveLeaveNote(state: CollaborationState): string {
    if (state.isHost) {
        if (state.peers.length === 0) {
            return 'Nobody has joined yet.';
        }
        const firstPeer = state.peers[0];
        if (state.peers.length === 1 && firstPeer) {
            return `Ends the session for ${firstPeer.name} too.`;
        }
        return 'Ends the session for everyone.';
    }
    if (state.connectionStatus === 'connecting') {
        return 'Stops connecting.';
    }
    return 'The others go on without you.';
}

export function formatQuarantinedNotice(state: CollaborationState): string | null {
    if (state.quarantinedPeerIds.length === 0) {
        return null;
    }
    const names = state.quarantinedPeerIds.map((peerId) => {
        const match = state.peers.find((peer) => peer.id === peerId);
        return match ? match.name : 'a peer';
    });
    return (
        `Stopped syncing with ${names.join(', ')} — their changes could not be applied after repeated attempts. ` +
        'Have them rejoin the session.'
    );
}
