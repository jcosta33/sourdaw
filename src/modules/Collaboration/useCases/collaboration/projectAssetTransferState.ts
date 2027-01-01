import { type AssetTransfer } from '../assetTransfer';

export const projectAssetTransferState: { current: { ownerId: string; transfer: AssetTransfer } | null } = {
    current: null,
};
