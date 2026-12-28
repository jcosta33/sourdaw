import {
    type PadState,
    createDefaultPad,
    TOASTER_PAD_COUNT,
    withAuthoredDefaultPadVoicing,
} from '../models/ToasterKit';
import { createAuthoredPercussionPad, type PercussionVoicing } from '../models/ToasterPercussionVoicings';

export function factoryPadsFrom(start: number, voicings: Record<number, PercussionVoicing> = {}): PadState[] {
    return Array.from({ length: TOASTER_PAD_COUNT - 2 - start }, (_, offset) => {
        const index = start + offset;
        const voicing = voicings[index];
        if (voicing) {
            return createAuthoredPercussionPad(index, voicing);
        }
        return withAuthoredDefaultPadVoicing(createDefaultPad(index));
    });
}
