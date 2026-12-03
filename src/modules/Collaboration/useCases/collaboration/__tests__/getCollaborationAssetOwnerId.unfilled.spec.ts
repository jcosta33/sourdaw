import { expect, it } from 'vitest';

import { collaborationAssetOwnership } from '../getCollaborationAssetOwnerId';

// Vitest gives this file a fresh module graph, so the port has not been filled.
it('throws naming the port and its registrar when no asset owner provider is registered', () => {
    expect(() => collaborationAssetOwnership.getOwnerId()).toThrow(
        'collaborationAssetOwnership.getOwnerId: no asset owner provider is registered; call configureCollaborationAssetOwner() from registerCorePorts() in src/app/bootstrap.ts'
    );
});
