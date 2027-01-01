import { startAssetBitmapLifecycle } from '../useCases/assetBitmapLifecycle';

type CollaborationAssetOwnershipProvider = {
    captureOwnerId: () => string | undefined;
};

let provider: CollaborationAssetOwnershipProvider | null = null;
let stopBitmapLifecycle: (() => void) | undefined;

export function configureCollaborationAssetOwner(nextProvider: CollaborationAssetOwnershipProvider): void {
    stopBitmapLifecycle?.();
    provider = nextProvider;
    stopBitmapLifecycle = startAssetBitmapLifecycle();
}

export const collaborationAssetOwnership = {
    isCurrentOwnerId(ownerId: string): boolean {
        return provider?.captureOwnerId() === ownerId;
    },
    /** Capture the active project's opaque durable-asset owner identity. */
    getOwnerId(): string {
        if (provider === null) {
            throw new Error(
                'collaborationAssetOwnership.getOwnerId: no asset owner provider is registered; call configureCollaborationAssetOwner() from registerCorePorts() in src/app/bootstrap.ts'
            );
        }
        const ownerId = provider.captureOwnerId();
        if (!ownerId) {
            throw new Error('The active project has no durable asset owner identity');
        }
        return ownerId;
    },
};
