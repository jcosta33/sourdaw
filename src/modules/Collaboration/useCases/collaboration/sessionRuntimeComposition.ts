import { logger } from '#/infra/logger/appLogger';
import { setupProjectionBridge } from '#/modules/CrdtDocument/useCases';

import { PeerConnectionManager } from '../../repositories/peerConnection';
import { AssetTransfer } from '../assetTransfer';
import { AutomergeSync } from '../automergeSync';

import { sessionAssetResolution } from './sessionAssetResolution';
import {
    type InitializeSessionRuntimeOptions,
    type InstalledSessionOwner,
    type SessionOwnerLiveness,
    type SessionRuntimeLifecycle,
    type SessionState,
} from './sessionContracts';
import { sessionPeerRoster } from './sessionPeerRoster';
import { sessionSyncHooks } from './sessionSyncHooks';

type SessionRuntimeCompositionContext = {
    state: SessionState;
    liveness: SessionOwnerLiveness;
    lifecycle: SessionRuntimeLifecycle;
};

type SessionRuntimeInstallContext = SessionRuntimeCompositionContext & {
    assetOwnerId: string;
    options: InitializeSessionRuntimeOptions;
};

function installSessionPeerManager(
    context: SessionRuntimeInstallContext,
    owner: InstalledSessionOwner
): PeerConnectionManager {
    const { state, liveness } = context;
    const peerManager = new PeerConnectionManager({
        onMessage: (input) => {
            if (liveness.canWrite(owner)) {
                sessionPeerRoster.handlePeerMessage(owner, state, input);
            }
        },
        onConnected: (peerId) => {
            if (liveness.canWrite(owner)) {
                sessionPeerRoster.handlePeerConnected(owner, state, liveness, peerId);
            }
        },
        onDisconnected: (peerId) => {
            if (liveness.canWrite(owner)) {
                sessionPeerRoster.handlePeerDisconnected(owner, state, liveness, peerId);
            }
        },
        onSendError: ({ error }) => {
            logger.warn('[Collaboration] Failed to broadcast to a peer:', error);
            if (liveness.canWrite(owner)) {
                sessionSyncHooks.setCollaborationError(
                    'Could not send project changes to a peer — they may be out of date.'
                );
            }
        },
    });
    owner.peerManager = peerManager;
    state.peerManager = peerManager;
    return peerManager;
}

function installSessionSyncRuntime(
    context: SessionRuntimeCompositionContext,
    owner: InstalledSessionOwner,
    peerManager: PeerConnectionManager
): void {
    const { state, liveness } = context;
    const automergeSync = new AutomergeSync(peerManager, sessionSyncHooks.buildAutomergeSyncHooks(owner, liveness));
    owner.automergeSync = automergeSync;
    state.automergeSync = automergeSync;
    automergeSync.start();
    const cleanupProjectionBridge = setupProjectionBridge();
    owner.cleanupProjectionBridge = cleanupProjectionBridge;
    state.cleanupProjectionBridge = cleanupProjectionBridge;
}

function installSessionAssetRuntime(
    context: SessionRuntimeInstallContext,
    owner: InstalledSessionOwner,
    peerManager: PeerConnectionManager
): void {
    const { state, liveness, assetOwnerId, options } = context;
    const assetTransfer = new AssetTransfer(
        peerManager,
        {
            onAssetAvailable: (hash) => {
                if (liveness.canWrite(owner)) {
                    void sessionAssetResolution.resolveAssetForClips(owner, hash, liveness);
                }
            },
            onProgress: (_hash, _received, _total) => {
                // Could update a UI progress indicator.
            },
            // Transfer failure leaves the session connected. Only the producer
            // knows whether a scheduler retry remains within this session's budget.
            onTransferFailed: (hash, reason, disposition) => {
                logger.warn(`[Collaboration] Asset transfer failed for ${hash}: ${reason}`);
                if (liveness.canWrite(owner)) {
                    const retryMessage =
                        disposition === 'abandoned'
                            ? 'This session will not automatically request this asset again.'
                            : 'Playing over the affected clips asks again after the retry cooldown.';
                    sessionSyncHooks.setCollaborationError(
                        `Could not receive shared audio from a peer — ${reason}. ${retryMessage}`
                    );
                }
            },
        },
        assetOwnerId,
        undefined,
        {
            durableStagingReady: options.rebindToSynchronizedOwner !== true,
            handoffSourceOwnerIds: options.handoffSourceOwnerIds,
        }
    );
    owner.assetTransfer = assetTransfer;
    state.assetTransfer = assetTransfer;
    owner.unsubscribeAssetAliases = sessionAssetResolution.observeActiveAssetAliases(owner, liveness);

    function queueAssetOwnershipTask<Result>(task: () => Promise<Result>): Promise<Result> {
        const result = state.assetOwnershipTask.then(() => {
            if (!liveness.canWrite(owner) || owner.assetTransfer !== assetTransfer) {
                throw new Error('Collaboration session was superseded');
            }
            return task();
        });
        state.assetOwnershipTask = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    }
    if (options.rebindToSynchronizedOwner) {
        owner.synchronizeAssetOwner = (nextOwnerId) =>
            queueAssetOwnershipTask(async () => {
                const prepared = await assetTransfer.prepareDurableOwnerRebind(nextOwnerId);
                if (prepared.status === 'failed') {
                    throw new Error(`Durable asset owner handoff preparation failed: ${prepared.reason}`);
                }
                return prepared;
            });
        state.synchronizeAssetOwner = owner.synchronizeAssetOwner;
    }
}

async function initializeSessionRuntime(
    assetOwnerId: string,
    context: SessionRuntimeCompositionContext,
    options: InitializeSessionRuntimeOptions = {}
): Promise<PeerConnectionManager> {
    const { lifecycle } = context;
    const installContext: SessionRuntimeInstallContext = { ...context, assetOwnerId, options };
    const owner: InstalledSessionOwner = {
        retired: false,
        peerManager: null,
        automergeSync: null,
        assetTransfer: null,
        cleanupProjectionBridge: null,
        unsubscribeAssetAliases: null,
        resolvingAssetAliasKeys: new Set(),
        synchronizeAssetOwner: null,
    };
    lifecycle.install(owner);

    try {
        const peerManager = installSessionPeerManager(installContext, owner);
        installSessionSyncRuntime(context, owner, peerManager);
        installSessionAssetRuntime(installContext, owner, peerManager);
        return peerManager;
    } catch (error) {
        lifecycle.cleanup(owner);
        try {
            await lifecycle.settleRetainedTeardown();
        } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Collaboration setup and durable cleanup both failed', {
                cause: cleanupError,
            });
        }
        throw error;
    }
}

/** Installs one collaboration session owner and wires its transport, sync, asset and branch collaborators. */
export const sessionRuntimeComposition = {
    initializeSessionRuntime,
};
