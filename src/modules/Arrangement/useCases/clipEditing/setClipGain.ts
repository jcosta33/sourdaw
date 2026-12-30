import { updateClip } from '../../repositories/track/updateClip';
import { clampClipGain } from '../../transformers/clampClipGain';

export const CLIP_GAIN_CONTROL_LABELS = {
    section: 'Gain',
    control: 'Clip Gain',
} as const;

export function setClipGain(clipId: string, gain: number): boolean {
    return updateClip(clipId, (context) => ({ ...context, gain: clampClipGain(gain) }));
}
