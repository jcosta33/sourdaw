type CollaborationFacts = {
    isEnabled: boolean;
    isHost: boolean;
    connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
    peers: { isConnected: boolean }[];
};

/** The status bar's words for the collaboration session. */
export function describeCollaboration({ isEnabled, isHost, connectionStatus, peers }: CollaborationFacts): string {
    if (connectionStatus === 'connecting') {
        return 'Connecting…';
    }
    // A join that failed leaves the session off, so there was no connection to lose.
    if (connectionStatus === 'error' && !isEnabled) {
        return 'Join failed';
    }
    // A host reads "disconnected" while it waits for someone to answer, so only a joiner has lost anything.
    const joinerCutOff = connectionStatus === 'disconnected' && isEnabled && !isHost;
    if (connectionStatus === 'error' || joinerCutOff) {
        return 'Connection lost';
    }
    // `peers` never holds the local user, and keeps a dropped peer until its cleanup timer removes it.
    const people = 1 + peers.filter((peer) => peer.isConnected).length;
    if (people === 1) {
        return 'Just you here';
    }
    return `${String(people)} people here`;
}
