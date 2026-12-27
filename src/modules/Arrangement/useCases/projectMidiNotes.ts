import { type midiStore } from '#/modules/MIDI/stores';

import { type ClipRenderModel } from '../models/TimelineRenderModel';

type SourceMidiNotes = NonNullable<typeof midiStore.value>['notesByClipId'][string];

const miniNotesBySource = new WeakMap<SourceMidiNotes, ClipRenderModel['midiNotes']>();

/**
 * A clip's notes as the renderers read them. The same array comes back for as long as the store
 * holds the same notes, so what a renderer derives from it survives a rebuild of the model.
 */
export function projectMidiNotes(notes: SourceMidiNotes): ClipRenderModel['midiNotes'] {
    let projected = miniNotesBySource.get(notes);
    if (!projected) {
        projected = notes.map((note) => ({
            id: note.id,
            pitch: note.pitch,
            startBeat: note.startBeat,
            duration: note.duration,
            velocity: note.velocity,
        }));
        miniNotesBySource.set(notes, projected);
    }
    return projected;
}
