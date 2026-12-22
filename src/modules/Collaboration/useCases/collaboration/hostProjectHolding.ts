import {
    type Doc,
    type SyncState,
    clone,
    generateSyncMessage,
    getHeads,
    hasHeads,
    init,
    initSyncState,
    receiveSyncMessage,
} from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { DOC_PREFIX_ROOT } from '#/modules/CrdtDocument/useCases';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { type PeerMessage } from '../../models/CollaborationTypes';

/**
 * The host's root, received apart from the open project. Every reply is made
 * from this document, which starts empty, so nothing of the open project can
 * reach the host through it.
 */
export function createHostProjectHolding(send: (message: PeerMessage) => Promise<void> | void) {
    let document: Doc<unknown> = init();
    let syncState: SyncState = initSyncState();

    function reply(): void {
        const [nextSyncState, message] = generateSyncMessage(document, syncState);
        syncState = nextSyncState;
        if (!message) {
            return;
        }
        // A send fails only on a channel that is no longer open, and the
        // exchange starts over when it opens again.
        void Promise.resolve(send({ type: 'crdt-sync', docId: DOC_PREFIX_ROOT, data: bytesToBase64(message) })).catch(
            (error: unknown) => {
                logger.warn('[Collaboration] Failed to ask the host for its project', error);
            }
        );
    }

    return {
        /** Ask from the beginning; the host has also reset what it believes was sent. */
        start(): void {
            syncState = initSyncState();
            reply();
        },
        receive(data: string): void {
            try {
                [document, syncState] = receiveSyncMessage(clone(document), syncState, base64ToBytes(data));
            } catch (error) {
                logger.warn('[Collaboration] Malformed sync message from the host', error);
                return;
            }
            reply();
        },
        /** Whether everything the host has advertised is here. */
        isComplete(): boolean {
            const theirHeads = syncState.theirHeads;
            return Boolean(theirHeads && getHeads(document).length > 0 && hasHeads(document, theirHeads));
        },
        read(): { document: Doc<unknown>; syncState: SyncState } {
            return { document, syncState };
        },
    };
}
