import {
    type PadState,
    createDefaultPad,
    TOASTER_PAD_COUNT,
    withDefaultCymbalArticulation,
} from '../models/ToasterKit';
import { createAuthoredPercussionPad, type PercussionVoicing } from '../models/ToasterPercussionVoicings';

export function factoryPadsFrom(start: number, voicings: Record<number, PercussionVoicing> = {}): PadState[] {
    return Array.from({ length: TOASTER_PAD_COUNT - 2 - start }, (_, offset) => {
        const index = start + offset;
        const voicing = voicings[index];
        return voicing
            ? createAuthoredPercussionPad(index, voicing)
            : withDefaultCymbalArticulation(createDefaultPad(index));
    });
}
