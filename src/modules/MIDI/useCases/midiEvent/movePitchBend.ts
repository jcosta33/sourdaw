import { trackStore } from '#/modules/Arrangement/stores';
import { clampPitchBend } from '#/utils/midiData';

import { midiStore } from '../../stores/midiStore';

import { resolveMidiControlPointFloor } from './resolveMidiControlPointFloor';

/**
 * Move a pitch bend event to a new position and/or value.
 * MIDI pitch bend is 14-bit: -8192..8191 (center = 0).
 */
export function movePitchBend(clipId: string, pbId: string, newBeat: number, newValue: number): void {
    const state = midiStore.value;
    if (!state) {
        return;
    }

    const existing = state.pitchBendByClipId[clipId];
    if (!existing) {
        return;
    }

    const floor = resolveMidiControlPointFloor(clipId, trackStore.value?.tracks ?? []);

    midiStore.set({
        ...state,
        pitchBendByClipId: {
            ...state.pitchBendByClipId,
            [clipId]: existing.map((pb) =>
                pb.id === pbId ? { ...pb, beat: Math.max(floor, newBeat), value: clampPitchBend(newValue) } : pb
            ),
        },
    });
}
