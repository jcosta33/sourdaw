import { timelineEditingStore } from '#/modules/Arrangement/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type AgentRunScope } from '../models/AgentRun';
import { type ProjectContext } from '../models/ProjectContext';

import { readPlaceInTime } from './readPlaceInTime';

type Ranges = AgentRunScope['targetRanges'];
type Range = Ranges[number];
type ClipId = string;

/** What places the notes of a clip in the song, whether the project holds it or the batch creates it. */
type PlacedClip = Pick<
    ProjectContext['tracks'][number]['clips'][number],
    'startBeat' | 'endBeat' | 'midiOffsetBeats' | 'loopEnabled'
>;

type ClipBatch = {
    actions: readonly AppAction[];
    actionIndex: number;
    tracks: ProjectContext['tracks'];
};

/** Every song beat the clip or note edit at `actionIndex` changes. */
export function placeClipAction(
    actions: readonly AppAction[],
    actionIndex: number,
    tracks: ProjectContext['tracks']
): Ranges | 'unreadable' {
    const batch = { actions, actionIndex, tracks };
    const action = actions[actionIndex];
    if (action === undefined) {
        return 'unreadable';
    }
    switch (readPlaceInTime(action)) {
        case 'note-spans':
            return placeNotes(batch, action);
        case 'clip-span':
            return placeClipSpan(batch, action);
        case 'new-clip':
            return placeNewClip(action);
        case 'removed-clip':
            return placeRemovedClip(batch, action);
        case 'trimmed-clip':
            return placeTrim(batch, action);
        case 'copied-clip':
            return placeCopy(batch, action);
        case 'moved-clip':
            return placeMovedClips(batch, action);
        default:
            return 'unreadable';
    }
}

function readClipId(action: AppAction): ClipId | null {
    if ('payload' in action && typeof action.payload === 'object' && 'clipId' in action.payload) {
        return typeof action.payload.clipId === 'string' ? action.payload.clipId : null;
    }
    return null;
}

/** Whether an action may leave the clip somewhere other than where the project holds it now. */
function mayRelocate(action: AppAction, clipId: ClipId): boolean {
    if (action.type === 'moveClips') {
        return action.payload.moves.some((move) => move.clipId === clipId);
    }
    const placeInTime = readPlaceInTime(action);
    return (
        readClipId(action) === clipId &&
        (placeInTime === 'moved-clip' || placeInTime === 'trimmed-clip' || placeInTime === 'unread')
    );
}

/**
 * The clip as the project holds it before the batch. Null when the project does not hold it, or an earlier
 * action of the batch may have relocated it.
 */
function readHeldClip(batch: ClipBatch, clipId: ClipId): PlacedClip | null {
    if (batch.actions.slice(0, batch.actionIndex).some((earlier) => mayRelocate(earlier, clipId))) {
        return null;
    }
    return batch.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId) ?? null;
}

/** The clip an earlier action of the batch creates under this id. */
function readCreatedClip(batch: ClipBatch, clipId: ClipId): PlacedClip | null {
    for (const earlier of batch.actions.slice(0, batch.actionIndex)) {
        if ((earlier.type === 'addClip' || earlier.type === 'drawClip') && earlier.payload.id === clipId) {
            return earlier.payload;
        }
    }
    return null;
}

/** Note beats are clip media beats; a looping clip repeats a note over its whole span. */
function placeNotes(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    if (action.type !== 'addNotes') {
        return 'unreadable';
    }
    const { clipId, notes } = action.payload;
    const clip = readHeldClip(batch, clipId) ?? readCreatedClip(batch, clipId);
    if (clip === null) {
        return 'unreadable';
    }
    if (clip.loopEnabled) {
        return [{ startBeat: clip.startBeat, endBeat: clip.endBeat }];
    }
    const mediaOrigin = clip.startBeat - (clip.midiOffsetBeats ?? 0);
    return notes.map((note) => ({
        startBeat: mediaOrigin + note.startBeat,
        endBeat: mediaOrigin + note.startBeat + note.duration,
    }));
}

function readSpan(batch: ClipBatch, clipId: ClipId | null): Range | null {
    const clip = clipId === null ? null : readHeldClip(batch, clipId);
    return clip === null ? null : { startBeat: clip.startBeat, endBeat: clip.endBeat };
}

function placeClipSpan(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    const span = readSpan(batch, readClipId(action));
    return span === null ? 'unreadable' : [span];
}

/** A ripple draw also shifts the clips after it, which the action does not name. */
function placeNewClip(action: AppAction): Ranges | 'unreadable' {
    if (action.type === 'addClip' || (action.type === 'drawClip' && !action.payload.ripple)) {
        return [{ startBeat: action.payload.startBeat, endBeat: action.payload.endBeat }];
    }
    return 'unreadable';
}

/** A ripple removal also shifts the clips after it. The preference is read as the handler reads it. */
function placeRemovedClip(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    if (action.type !== 'removeClip') {
        return 'unreadable';
    }
    if (action.payload.ripple ?? timelineEditingStore.value?.rippleEditing ?? false) {
        return 'unreadable';
    }
    return placeClipSpan(batch, action);
}

function between(first: number, second: number): Range {
    return { startBeat: Math.min(first, second), endBeat: Math.max(first, second) };
}

/** A trim changes the beats between the edge it moves and where that edge lands. */
function placeTrim(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    const span = readSpan(batch, readClipId(action));
    if (span === null) {
        return 'unreadable';
    }
    if (action.type === 'trimClipStart') {
        return [between(span.startBeat, action.payload.newStartBeat)];
    }
    if (action.type === 'trimClipEnd') {
        return [between(span.endBeat, action.payload.newEndBeat)];
    }
    return 'unreadable';
}

function placeCopy(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    if (action.type !== 'duplicateClipAt') {
        return 'unreadable';
    }
    const source = readSpan(batch, action.payload.clipId);
    if (source === null) {
        return 'unreadable';
    }
    const { startBeat } = action.payload;
    return [{ startBeat, endBeat: startBeat + source.endBeat - source.startBeat }];
}

function readMoves(action: AppAction): ReadonlyArray<{ clipId: ClipId; toStartBeat: (from: number) => number }> | null {
    if (action.type === 'nudgeClip') {
        const { clipId, beats } = action.payload;
        return [{ clipId, toStartBeat: (from) => Math.max(0, from + beats) }];
    }
    if (action.type === 'moveClip') {
        const { clipId, startBeat } = action.payload;
        return [{ clipId, toStartBeat: () => startBeat }];
    }
    // A ripple also shifts neighbouring clips, which the moves do not name.
    if (action.type === 'moveClips' && !action.payload.ripple) {
        return action.payload.moves.map(({ clipId, startBeat }) => ({ clipId, toStartBeat: () => startBeat }));
    }
    return null;
}

/** A move changes both the span the clip leaves and the span it lands on. */
function placeMovedClips(batch: ClipBatch, action: AppAction): Ranges | 'unreadable' {
    const moves = readMoves(action);
    if (moves === null) {
        return 'unreadable';
    }
    const places: Ranges = [];
    for (const { clipId, toStartBeat } of moves) {
        const span = readSpan(batch, clipId);
        if (span === null) {
            return 'unreadable';
        }
        const startBeat = toStartBeat(span.startBeat);
        places.push(span, { startBeat, endBeat: startBeat + span.endBeat - span.startBeat });
    }
    return places;
}
