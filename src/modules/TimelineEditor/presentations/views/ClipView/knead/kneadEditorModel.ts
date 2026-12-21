import { type KneadClipState } from '#/modules/Knead/stores';

export const KNEAD_ROW_HEIGHT = 24;

export const averageKneadPitchCents = (blobs: KneadClipState['blobs']): number =>
    blobs.reduce((total, blob) => total + (blob.pitchCenterCents || 6000), 0) / (blobs.length || 1);

export const resolveKneadContourAverageCents = (kneadState: KneadClipState | undefined): number => {
    const average = kneadState ? averageKneadPitchCents(kneadState.blobs) : 6000;
    return average || 6000;
};
