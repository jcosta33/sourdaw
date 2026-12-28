import { type AppAction, type AppActionType } from '#/utils/handlerContract';

import { type MidiNote } from '../../models/MidiNote';
import { cloneMidiNoteForAdmission } from '../../transformers/cloneMidiNoteForAdmission';

type ActionOf<Type extends AppActionType> = Extract<AppAction, { type: Type }>;

export function projectAppendOverdubControllers(
    action: ActionOf<'appendOverdubControllers'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    for (const clip of action.payload.clips) {
        if (!clip.notes || clip.notes.length === 0) {
            continue;
        }
        const existing = notesByClipId[clip.clipId] ?? [];
        const existingIds = new Set(existing.map((note) => note.id));
        const toAppend = clip.notes
            .filter((note) => !existingIds.has(note.id))
            .map((note) => cloneMidiNoteForAdmission(note));
        if (toAppend.length > 0) {
            notesByClipId[clip.clipId] = [...existing, ...toAppend];
        }
    }
}

export function projectRemoveOverdubControllers(
    action: ActionOf<'removeOverdubControllers'>,
    notesByClipId: Record<string, MidiNote[]>
): void {
    for (const clip of action.payload.clips) {
        if (!clip.noteIds || clip.noteIds.length === 0) {
            continue;
        }
        const existing = notesByClipId[clip.clipId];
        if (!existing) {
            continue;
        }
        const ids = new Set(clip.noteIds);
        const kept = existing.filter((note) => !ids.has(note.id));
        if (kept.length === existing.length) {
            continue;
        }
        if (kept.length === 0 && clip.notesListExisted === false) {
            delete notesByClipId[clip.clipId];
        } else {
            notesByClipId[clip.clipId] = kept;
        }
    }
}
