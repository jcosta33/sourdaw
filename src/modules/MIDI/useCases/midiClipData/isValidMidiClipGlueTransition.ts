import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';
import { valuesEqual } from '#/utils/structuralEquality';

import { type MidiStoreState } from '../../stores/midiStore';

import { type MidiGlueSource, projectMidiClipGlueState } from './projectMidiClipGlueState';

type IsValidMidiClipGlueTransitionInput = {
    sources: readonly MidiGlueSource[];
    targetClipId: string;
    before: MidiClipGlueActionSnapshot;
    after: MidiClipGlueActionSnapshot;
};

function reconstructMidiStoreState(before: MidiClipGlueActionSnapshot): MidiStoreState {
    const notesByClipId: MidiStoreState['notesByClipId'] = {};
    const ccByClipId: MidiStoreState['ccByClipId'] = {};
    const pitchBendByClipId: MidiStoreState['pitchBendByClipId'] = {};
    for (const { clipId, data } of before.clips) {
        if (data.notes.present) {
            notesByClipId[clipId] = [...data.notes.value];
        }
        if (data.controlChanges.present) {
            ccByClipId[clipId] = [...data.controlChanges.value];
        }
        if (data.pitchBends.present) {
            pitchBendByClipId[clipId] = [...data.pitchBends.value];
        }
    }
    const state: MidiStoreState = {
        probabilitySeed: 0,
        notesByClipId,
        ccByClipId,
        pitchBendByClipId,
    };
    if (before.migratedAbsoluteNoteClipIds.present) {
        state.migratedAbsoluteNoteClipIds = [...before.migratedAbsoluteNoteClipIds.value];
    }
    return state;
}

export function isValidMidiClipGlueTransition({
    sources,
    targetClipId,
    before,
    after,
}: IsValidMidiClipGlueTransitionInput): boolean {
    const projected = projectMidiClipGlueState(reconstructMidiStoreState(before), { sources, targetClipId });
    return projected !== null && valuesEqual(projected.previous, before) && valuesEqual(projected.next, after);
}
