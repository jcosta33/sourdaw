import { type TimelineRenderModel } from '../models/TimelineRenderModel';
import { inlineMidiNotePreviewRef } from '../stores/inlineMidiNotePreviewRef';

type TrackModel = TimelineRenderModel['tracks'][number];
type ClipModel = TrackModel['clips'][number];
type NotePreview = NonNullable<typeof inlineMidiNotePreviewRef.current>;

function applyPreviewToClip(clip: ClipModel, notePreview: NotePreview): ClipModel {
    if (clip.id !== notePreview.clipId) {
        return clip;
    }
    const noteIndex = clip.midiNotes.findIndex((note) => note.id === notePreview.noteId);
    if (noteIndex === -1) {
        return clip;
    }
    const midiNotes = clip.midiNotes.map((note) => {
        if (note.id !== notePreview.noteId) {
            return note;
        }
        return { ...note, pitch: notePreview.pitch, startBeat: notePreview.startBeat };
    });
    return { ...clip, midiNotes };
}

function applyPreviewToTrack(track: TrackModel, notePreview: NotePreview): TrackModel {
    let trackChanged = false;
    const clips: ClipModel[] = [];
    for (const clip of track.clips) {
        const updated = applyPreviewToClip(clip, notePreview);
        if (updated !== clip) {
            trackChanged = true;
        }
        clips.push(updated);
    }
    if (!trackChanged) {
        return track;
    }
    return { ...track, clips };
}

export function applyInlineMidiNotePreview(cachedModel: TimelineRenderModel): TimelineRenderModel {
    const notePreview = inlineMidiNotePreviewRef.current;
    if (!notePreview) {
        return cachedModel;
    }

    let changed = false;
    const tracks: TrackModel[] = [];
    for (const track of cachedModel.tracks) {
        const updated = applyPreviewToTrack(track, notePreview);
        if (updated !== track) {
            changed = true;
        }
        tracks.push(updated);
    }

    if (!changed) {
        return cachedModel;
    }

    return { ...cachedModel, tracks, dataDirty: true };
}
