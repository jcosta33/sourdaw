import { scheduledAudioPartIdentity } from './scheduledAudioPartIdentity';
import { scheduledPartMetadata } from './scheduledPartMetadata';
import { scheduledPartRetirement } from './scheduledPartRetirement';

export type { ResolvedAudioPart, ScheduledPartSource, ScheduledPartTag } from './scheduledAudioPartIdentity';
export type { ScheduledPartMetadataSnapshot } from './scheduledPartMetadata';

const { playableAudioBufferId, partProgramme, audioPartKey } = scheduledAudioPartIdentity;
const {
    recordScheduledPartKey,
    forgetScheduledAudioKey,
    compensationAt,
    partKeyForPass,
    clearScheduledPartMetadata,
    resetScheduledPartMetadata,
    snapshotScheduledPartMetadata,
    restoreScheduledPartMetadata,
    scheduledPartMetadataCount,
    peekReenteredTrackIds,
    consumeReenteredTrackIds,
} = scheduledPartMetadata;
const { cutSupersededParts, retireSupersededKeys } = scheduledPartRetirement;

export const scheduledAudioPartKeys = {
    playableAudioBufferId,
    partProgramme,
    audioPartKey,
    cutSupersededParts,
    recordScheduledPartKey,
    forgetScheduledAudioKey,
    compensationAt,
    partKeyForPass,
    retireSupersededKeys,
    clearScheduledPartMetadata,
    resetScheduledPartMetadata,
    snapshotScheduledPartMetadata,
    restoreScheduledPartMetadata,
    scheduledPartMetadataCount,
    peekReenteredTrackIds,
    consumeReenteredTrackIds,
};
