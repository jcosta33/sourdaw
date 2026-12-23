import { type TimelineRenderModel } from '../models/TimelineRenderModel';
import { inlineMidiNotePreviewRef } from '../stores/inlineMidiNotePreviewRef';

export function applyInlineMidiNotePreview(cachedModel: TimelineRenderModel): TimelineRenderModel {
    const notePreview = inlineMidiNotePreviewRef.current;
    if (!notePreview) {
        return cachedModel;
    }

    let changed = false;
    const tracks = cachedModel.tracks.map((track) => {
        let trackChanged = false;
        const clips = track.clips.map((clip) => {
            if (clip.id !== notePreview.clipId) {
                return clip;
            }

            let noteChanged = false;
            const midiNotes = clip.midiNotes.map((note) => {
                if (note.id !== notePreview.noteId) {
                    return note;
                }
                noteChanged = true;
                return { ...note, pitch: notePreview.pitch, startBeat: notePreview.startBeat };
            });

            if (!noteChanged) {
                return clip;
            }

            changed = true;
            trackChanged = true;
            return { ...clip, midiNotes };
        });

        if (!trackChanged) {
            return track;
        }

        return { ...track, clips };
    });

    if (!changed) {
        return cachedModel;
    }

    return { ...cachedModel, tracks, dataDirty: true };
}
