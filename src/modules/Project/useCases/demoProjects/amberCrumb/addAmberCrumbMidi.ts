import { setMidiStoreState } from '#/modules/MIDI/useCases';

import { syncArrangement } from '../demoUtils/syncArrangement';

import { addDrumMidi } from './addAmberCrumbDrums';
import { addAmberCrumbHarmony } from './addAmberCrumbHarmony';

import type { NotesByClipId } from './amberCrumbMidiHelpers';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

export function addAmberCrumbMidi(tracks: AmberCrumbTracks): void {
    const notesByClipId: NotesByClipId = {};
    addDrumMidi(tracks, notesByClipId);
    addAmberCrumbHarmony(tracks, notesByClipId);
    setMidiStoreState({ notesByClipId, ccByClipId: {}, pitchBendByClipId: {} });
    syncArrangement(tracks.orderedTracks);
}
