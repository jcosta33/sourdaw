import { collaborationAssetOwnership } from '../../ports/collaborationAssetOwner';
import { type AssetTransfer } from '../assetTransfer';

import { projectAssetTransferState } from './projectAssetTransferState';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

/** Observe ownership without creating or disposing a transfer. */
export function isCurrentAssetTransfer(transfer: AssetTransfer): boolean {
    if (runtime.state.assetTransfer) {
        return runtime.state.assetTransfer === transfer;
    }
    return (
        projectAssetTransferState.current?.transfer === transfer &&
        collaborationAssetOwnership.isCurrentOwnerId(projectAssetTransferState.current.ownerId)
    );
}
