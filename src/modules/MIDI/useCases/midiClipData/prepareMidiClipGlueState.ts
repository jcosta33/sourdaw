import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';

import { midiStore } from '../../stores/midiStore';

import { type PrepareMidiClipGlueStateInput, projectMidiClipGlueState } from './projectMidiClipGlueState';

export function prepareMidiClipGlueState(
    input: PrepareMidiClipGlueStateInput
): { previous: MidiClipGlueActionSnapshot; next: MidiClipGlueActionSnapshot } | null {
    const state = midiStore.value;
    return state ? projectMidiClipGlueState(state, input) : null;
}
