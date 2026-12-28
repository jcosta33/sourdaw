import { clampClipFadeInDurationSeconds } from '#/utils/clipFadeScheduleClamp';

export function readOverdubFadeFrames(buffer: Pick<AudioBuffer, 'length' | 'sampleRate'>): number {
    const { length, sampleRate } = buffer;
    return Math.floor(clampClipFadeInDurationSeconds(0, (length - 1) / sampleRate) * sampleRate);
}
