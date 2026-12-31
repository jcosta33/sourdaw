import { trackStore } from '#/modules/Arrangement/stores';
import { clampMidiData7 } from '#/utils/midiData';

import { midiStore } from '../../stores/midiStore';

import { resolveMidiControlPointFloor } from './resolveMidiControlPointFloor';

export function moveMidiCC(clipId: string, ccId: string, newBeat: number, newValue: number): void {
    const state = midiStore.value;
    if (!state) {
        return;
    }

    const existing = state.ccByClipId[clipId];
    if (!existing) {
        return;
    }

    const floor = resolveMidiControlPointFloor(clipId, trackStore.value?.tracks ?? []);

    midiStore.set({
        ...state,
        ccByClipId: {
            ...state.ccByClipId,
            [clipId]: existing.map((context) =>
                context.id === ccId
                    ? { ...context, beat: Math.max(floor, newBeat), value: clampMidiData7(newValue) }
                    : context
            ),
        },
    });
}
