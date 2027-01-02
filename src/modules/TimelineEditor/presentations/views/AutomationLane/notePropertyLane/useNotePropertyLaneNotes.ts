import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';

import { resolveClipBeatOriginForTracks, resolveClipSongGridOriginForTracks } from '../../../helpers/audibleNoteWindow';

import {
    type BuildLaneNotesInput,
    type LaneNoteEntry,
    type NotePropertyMidiState,
    type NotePropertyTrackState,
    DEFAULT_NOTE_PROPERTY_MIDI_STATE,
    DEFAULT_NOTE_PROPERTY_TRACK_STATE,
    buildLaneNotes,
    colorForClipInTracks,
    selectLaneSelection,
} from './notePropertyLaneModel';

type NotePropertyLaneNotes = {
    laneNotes: LaneNoteEntry[];
    selectedEntries: LaneNoteEntry[];
    sortedSelected: LaneNoteEntry[];
    colorForClip: (clipId: string) => string;
    originBeat: number;
    gridOriginBeat: number;
};

/** The notes a property lane shows, the selected ones among them and each owner clip's colour. */
export const useNotePropertyLaneNotes = ({
    clipId,
    primaryClipNotes,
    openedClipNotes,
    selectedNoteIds,
}: Omit<BuildLaneNotesInput, 'notesByClipId'>): NotePropertyLaneNotes => {
    const midiState = useStore<NotePropertyMidiState>(midiStore, DEFAULT_NOTE_PROPERTY_MIDI_STATE);
    const trackState = useStore<NotePropertyTrackState>(trackStore, DEFAULT_NOTE_PROPERTY_TRACK_STATE);

    const laneNotes = buildLaneNotes({
        clipId,
        notesByClipId: midiState.notesByClipId,
        primaryClipNotes,
        openedClipNotes,
        selectedNoteIds,
    });
    const { selectedEntries, sortedSelected } = selectLaneSelection(laneNotes, selectedNoteIds);
    const colorForClip = (ownerClipId: string): string => colorForClipInTracks(trackState, ownerClipId);
    const originBeat = resolveClipBeatOriginForTracks(clipId, trackState.tracks);
    const gridOriginBeat = resolveClipSongGridOriginForTracks(clipId, trackState.tracks);

    return { laneNotes, selectedEntries, sortedSelected, colorForClip, originBeat, gridOriginBeat };
};
