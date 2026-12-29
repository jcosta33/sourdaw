import type { PerDocSyncStateMap, SyncStateMap } from './automergeSyncContracts';

import type { PeerId } from '../models/CollaborationTypes';

/**
 * The protocol's agreement state: one Automerge `SyncState` per peer and
 * document. It records only what each peer is known to hold; it owns no
 * transport, persistence or quarantine policy.
 */
export class AutomergeSyncPeerState {
    private syncStates: SyncStateMap = new Map();

    get(peerId: PeerId): PerDocSyncStateMap | undefined {
        return this.syncStates.get(peerId);
    }

    set(peerId: PeerId, states: PerDocSyncStateMap): void {
        this.syncStates.set(peerId, states);
    }

    delete(peerId: PeerId): void {
        this.syncStates.delete(peerId);
    }

    /** Drop every peer's agreement for a document that no longer exists. */
    forgetDocument(docId: string): void {
        for (const peerStates of this.syncStates.values()) {
            peerStates.delete(docId);
        }
    }

    clear(): void {
        this.syncStates.clear();
    }
}
