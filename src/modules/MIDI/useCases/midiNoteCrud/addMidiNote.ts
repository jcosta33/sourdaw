import { clampMidiData7, clampVelocity } from '#/utils/midiData';

import { createMidiError } from '../../errors/MidiError';
import { createMidiNote, type MidiNote } from '../../models/MidiNote';
import { midiStore } from '../../stores/midiStore';
import { resolveMidiClipBeatFloor } from '../midiEvent/resolveMidiClipBeatFloor';

export function addMidiNote(
    clipId: string,
    pitch: number,
    startBeat: number,
    duration: number,
    velocity = 100
): MidiNote {
    const state = midiStore.value;
    if (!state) {
        throw createMidiError('MIDI store not initialized');
    }

    const floor = resolveMidiClipBeatFloor(clipId);
    const safePitch = Math.round(clampMidiData7(pitch));
    const safeVelocity = Math.round(clampVelocity(velocity));
    const safeStart = Math.max(floor, startBeat);
    const safeDuration = Math.max(0.0625, duration); // 64th note minimum

    const note = createMidiNote(safePitch, safeStart, safeDuration, safeVelocity);
    const existing = state.notesByClipId[clipId] ?? [];

    midiStore.set({
        ...state,
        notesByClipId: {
            ...state.notesByClipId,
            [clipId]: [...existing, note],
        },
    });

    return note;
}
