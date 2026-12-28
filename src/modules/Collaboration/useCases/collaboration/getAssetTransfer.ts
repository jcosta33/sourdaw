import { collaborationAssetOwnership } from '../../ports/collaborationAssetOwner';
import { PeerConnectionManager } from '../../repositories/peerConnection';
import { AssetTransfer } from '../assetTransfer';

import { projectAssetTransferState } from './projectAssetTransferState';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

function createProjectAssetTransfer(ownerId: string): AssetTransfer {
    const peerManager = new PeerConnectionManager({
        onMessage: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
    });
    return new AssetTransfer(
        peerManager,
        {
            onAssetAvailable: () => undefined,
            onProgress: () => undefined,
            onTransferFailed: () => undefined,
        },
        ownerId
    );
}

/** Return session transport when present, otherwise the active project's durable asset runtime. */
export function getAssetTransfer(): AssetTransfer | null {
    if (runtime.state.assetTransfer) {
        projectAssetTransferState.current?.transfer.dispose();
        projectAssetTransferState.current = null;
        return runtime.state.assetTransfer;
    }
    const ownerId = collaborationAssetOwnership.getOwnerId();
    if (projectAssetTransferState.current?.ownerId !== ownerId) {
        projectAssetTransferState.current?.transfer.dispose();
        projectAssetTransferState.current = { ownerId, transfer: createProjectAssetTransfer(ownerId) };
    }
    return projectAssetTransferState.current.transfer;
}
