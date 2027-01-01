import { beforeEach, describe, expect, it, vi } from 'vitest';

import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { collaborationStore } from '#/modules/Collaboration/stores';
import { getAssetTransfer, SharedAssetSizeError } from '#/modules/Collaboration/useCases';

import { audioBufferToWav } from '../audioBufferToWav';
import { stageAudioBufferAsset } from '../stageAudioBufferAsset';

vi.mock('../audioBufferToWav', () => ({ audioBufferToWav: vi.fn() }));

describe('cached audio staging', () => {
    beforeEach(() => {
        configureCollaborationAssetOwner({ captureOwnerId: () => 'cached-staging-test' });
        collaborationStore.set({ ...collaborationStore.value!, isEnabled: false });
    });

    it('refuses an oversized active session before encoding', async () => {
        collaborationStore.set({ ...collaborationStore.value!, isEnabled: true });
        const buffer = { length: 134217714, numberOfChannels: 1 } as AudioBuffer;
        await expect(stageAudioBufferAsset(buffer, 'large')).rejects.toBeInstanceOf(SharedAssetSizeError);
        expect(audioBufferToWav).not.toHaveBeenCalled();
    });

    it('rechecks an oversized solo lease when collaboration starts', async () => {
        const transfer = getAssetTransfer();
        if (!transfer) {
            throw new Error('Expected project transfer');
        }
        const stage = vi.spyOn(transfer, 'stageLocalAsset').mockResolvedValue({ hash: 'hash', leaseId: 'lease' });
        const release = vi.spyOn(transfer, 'releaseStagedAsset').mockImplementation(() => undefined);
        vi.mocked(audioBufferToWav).mockResolvedValue(new ArrayBuffer(4));
        try {
            const buffer = { length: 134217714, numberOfChannels: 1 } as AudioBuffer;
            const staged = await stageAudioBufferAsset(buffer, 'large');
            expect(staged?.warning).toContain('portable project export');
            expect(staged?.getRefusal()).toBeNull();
            collaborationStore.set({ ...collaborationStore.value!, isEnabled: true });
            configureCollaborationAssetOwner({ captureOwnerId: () => 'replacement-staging-test' });
            expect(getAssetTransfer()).not.toBe(transfer);
            expect(staged?.getRefusal()).toContain('shorter selection');
            collaborationStore.set({ ...collaborationStore.value!, isEnabled: false });
            expect(staged?.getRefusal()).toContain('project or collaboration session changed');
            staged?.release();
            expect(release).toHaveBeenCalledExactlyOnceWith('lease');
            expect(stage).toHaveBeenCalledOnce();
            expect(audioBufferToWav).toHaveBeenCalledWith(buffer, 32);
        } finally {
            stage.mockRestore();
            release.mockRestore();
        }
    });
});
