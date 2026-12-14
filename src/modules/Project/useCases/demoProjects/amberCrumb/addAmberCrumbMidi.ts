import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { syncArrangement } from '../demoUtils/syncArrangement';

import { addDrumMidi } from './addAmberCrumbDrums';
import { addKeysMidi, addTextureMidi } from './addAmberCrumbHarmony';

import type { AmberCrumbTracks } from './createAmberCrumbTracks';
import type { NotesByClipId } from './amberCrumbMidiHelpers';

export function addAmberCrumbMidi(tracks: AmberCrumbTracks): void {
    const notesByClipId: NotesByClipId = {};
    addDrumMidi(tracks, notesByClipId);
    addKeysMidi(tracks, notesByClipId);
    addTextureMidi(tracks, notesByClipId);
    setMidiStoreState({ notesByClipId, ccByClipId: {}, pitchBendByClipId: {} });
    syncArrangement(tracks.orderedTracks);
}
