import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { getMidiArticulationSemanticChanges } from '../../transformers/getMidiArticulationSemanticChanges';

import { formatContextTrackName } from './formatContextTrackName';

/** The articulation copy in words, or `null` when its clips or changes are not readable. */
export function describeCopiedArticulations(
    action: Extract<AppAction, { type: 'copyMidiArticulations' }>,
    context: ProjectContext
): string | null {
    const track = context.tracks.find((candidate) => candidate.id === action.payload.trackId);
    const source = track?.clips.find((clip) => clip.id === action.payload.sourceClipId);
    const target = track?.clips.find((clip) => clip.id === action.payload.targetClipId);
    const changes = getMidiArticulationSemanticChanges({
        notePairs: action.payload.notePairs,
        sourceNotes: action.payload.expectedSourceNotes,
        targetNotes: action.payload.expectedTargetNotes,
    });
    if (!track || !source || !target || !changes || changes.length === 0) {
        return null;
    }
    const trackName = formatContextTrackName(track.id, context) ?? track.name;
    const sourceNotesById = new Map(action.payload.expectedSourceNotes.map((note) => [note.id, note]));
    const targetNotesById = new Map(action.payload.expectedTargetNotes.map((note) => [note.id, note]));
    const noteChanges = changes
        .map((change) => {
            const current = change.currentTargetArticulation ?? 'none';
            const sourceValue = change.sourceArticulation ?? 'none';
            const targetNote = targetNotesById.get(change.targetNoteId);
            const sourceNote = sourceNotesById.get(change.sourceNoteId);
            const targetRef = targetNote
                ? `pitch ${String(targetNote.pitch)} at beat ${String(targetNote.startBeat)}`
                : 'note';
            const sourceRef = sourceNote
                ? `pitch ${String(sourceNote.pitch)} at beat ${String(sourceNote.startBeat)}`
                : 'note';
            return `target note (${targetRef}) from source note (${sourceRef}) articulation ${current} → ${sourceValue}`;
        })
        .join('; ');
    return `Track "${trackName}": "${source.name}" → "${target.name}"; ${noteChanges}; preserve target pitches, velocities, timing, and expression`;
}
