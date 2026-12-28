import { collaborationStore } from '#/modules/Collaboration/stores';
import {
    getAssetTransfer,
    isCurrentAssetTransfer,
    exceedsAssetSizeLimit,
    SharedAssetSizeError,
} from '#/modules/Collaboration/useCases';

import { getWavByteLength } from '../repositories/audioEncoders/getWavByteLength';

import { audioBufferToWav } from './audioBufferToWav';

export type StagedAudioBufferAsset = {
    hash: string;
    leaseId: string;
    getRefusal: () => string | null;
    release: () => void;
    promote: () => boolean;
    warning?: string;
};

const SOLO_WARNING =
    'The original can be kept in this project, but exceeds the current 512 MiB limit for collaboration and portable project export.';

/**
 * Encode an `AudioBuffer` to WAV bytes and stage them with the collaboration
 * asset owner, producing the shareable identity a clip can carry as its
 * `assetHash`.
 *
 * Buffers that exist only in the audio cache — imported sidebar samples,
 * generated AI renders — have no `File` to hand `stageLocalAsset`, so the
 * bytes a peer will verify and decode must be encoded here first. A staged
 * lease is a loan, not a commit: promote it once a clip carrying the hash is
 * committed, release it when the insertion is abandoned.
 *
 * Returns `null` when the collaboration use cases have no asset owner to
 * stage with. A real staging failure throws; callers must not publish a
 * shareable clip without the identity it was promised (#3759).
 */
export async function stageAudioBufferAsset(buffer: AudioBuffer, name: string): Promise<StagedAudioBufferAsset | null> {
    const assetTransfer = getAssetTransfer();
    if (!assetTransfer) {
        return null;
    }
    const oversized = exceedsAssetSizeLimit(getWavByteLength(buffer, 32));
    if (oversized && collaborationStore.value?.isEnabled) {
        throw new SharedAssetSizeError();
    }
    const bytes = await audioBufferToWav(buffer, 32);
    const staged = await assetTransfer.stageLocalAsset(new Blob([bytes], { type: 'audio/wav' }), name);
    return {
        hash: staged.hash,
        leaseId: staged.leaseId,
        release: () => assetTransfer.releaseStagedAsset(staged.leaseId),
        promote: () => assetTransfer.promoteStagedAsset(staged.leaseId),
        getRefusal: () => {
            if (oversized && collaborationStore.value?.isEnabled) {
                return new SharedAssetSizeError().message;
            }
            if (!isCurrentAssetTransfer(assetTransfer)) {
                return 'The project or collaboration session changed. Place the sample again.';
            }
            return null;
        },
        warning: oversized ? SOLO_WARNING : undefined,
    };
}
