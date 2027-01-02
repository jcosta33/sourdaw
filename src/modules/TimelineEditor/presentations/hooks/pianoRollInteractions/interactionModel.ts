import { type Dispatch, type MouseEvent, type KeyboardEvent, type RefObject, type SetStateAction } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { type playAuditionNote } from '#/modules/AudioEngine/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import {
    getNotesForClip,
    replaceMidiNotesIfUnchanged,
    restoreMidiNoteMembershipIfUnchanged,
    setNotesForClip,
    type projectPianoRollTakeNotes,
} from '#/modules/MIDI/useCases';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { quantizeMidiNoteToScale } from '#/utils/Music/MusicalScale';
import { valuesEqual } from '#/utils/structuralEquality';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { resolveClipBeatOriginForTracks, resolveClipSongGridOriginForTracks } from '../../helpers/audibleNoteWindow';
import { editPianoRollTakeNote, insertPianoRollTakeNote } from '../../helpers/editPianoRollTakeNote';
import {
    type DragState,
    type PianoRollLassoPath,
    type PianoRollMenu,
    getPianoRollRowTop,
} from '../../helpers/pianoRollConstants';
import { type PianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';

export type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

export type PianoRollChordType =
    | 'major'
    | 'minor'
    | 'dim'
    | 'aug'
    | 'sus2'
    | 'sus4'
    | '7'
    | 'maj7'
    | 'min7'
    | 'dim7'
    | 'aug7'
    | '6'
    | 'min6'
    | '9'
    | 'add9'
    | 'min9'
    | '7sus4';

export type PianoRollInteractionArgs = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    /**
     * The `overflow-auto` scroll container around the canvas. The canvas covers
     * the viewport, not the arrangement, so its own box tells you nothing about
     * which beats are under it — `scrollLeft` does. Every pointer position is
     * turned into content space through `contentX` below.
     */
    scrollRef: RefObject<HTMLElement | null>;
    /** Takes the row and note under the pointer. */
    pointed: Pick<PianoRollPointedSignal, 'set'>;
    clipId: string;
    trackId: string;
    notes: MidiNote[];
    /** A9: notes from all simultaneously-open clips, keyed by clip ID */
    openedClipNotes?: Record<string, MidiNote[]>;
    /** Selected occurrences keep their view IDs separate from immutable source row IDs. */
    takeProjections?: ReadonlyMap<string, PianoRollTakeNotes>;
    /** A9: which clip receives newly drawn notes */
    focusedClipId?: string;
    originBeat?: number;
    gridOriginBeat?: number;
    beatWidth: number;
    rowHeight: number;
    gridSnap: number;
    scaleType: string;
    scaleRoot: number;
    isFolded: boolean;
    stepInput: boolean;
    stepBeat: number;
    setStepBeat: Dispatch<SetStateAction<number>>;
    chordMode: boolean;
    chordType: PianoRollChordType;
    paintMode: boolean;
    lassoMode: boolean;
    selectedNoteIds: Set<string>;
    setSelectedNoteIds: Dispatch<SetStateAction<Set<string>>>;
    setZoom: Dispatch<SetStateAction<number>>;
    draw: () => void;
    /** R-A12: when true, note draw and move snaps pitch to nearest scale degree. */
    constrainToScale: boolean;
    /** R-A13: when true, hovering a note for 200ms plays a short audition. */
    notePreviewEnabled: boolean;
    drawPreviewRef: RefObject<{ beat: number; pitch: number; duration: number } | null>;
    rubberBandRef: RefObject<{ x: number; y: number; w: number; h: number } | null>;
    lassoPathRef: RefObject<PianoRollLassoPath | null>;
    dragPreviewRef: RefObject<{
        noteIds: Set<string>;
        beatDelta: number;
        pitchDelta: number;
        isDuplicate?: boolean;
        durationOverride?: Map<string, number>;
        beatOverride?: Map<string, { beat: number; duration: number }>;
        isHeld?: (note: Pick<MidiNote, 'pitch' | 'startBeat'>) => boolean;
    } | null>;
};

export type PianoRollInteractionHandlers = {
    handleMouseDown: (e: MouseEvent<HTMLCanvasElement>) => void;
    handleMouseMove: (e: MouseEvent<HTMLCanvasElement>) => void;
    handleMouseUp: (e: MouseEvent<HTMLCanvasElement>) => void;
    handleMouseLeave: (e: MouseEvent<HTMLCanvasElement>) => void;
    cancelLasso: () => boolean;
    handleDoubleClick: (e: MouseEvent<HTMLCanvasElement>) => void;
    handleKeyDown: (e: KeyboardEvent<HTMLCanvasElement>) => void;
    handleContextMenu: (e: MouseEvent<HTMLCanvasElement>) => void;
    ctxMenu: PianoRollMenu;
    setCtxMenu: Dispatch<SetStateAction<PianoRollMenu>>;
    hoverCursor: string;
};

export type PianoRollPendingStamp = {
    pitch: number;
    beat: number;
    chord?: { type: PianoRollChordType; clipId: string; duration: number };
};

export type PianoRollAuditionIntent = NonNullable<Parameters<typeof playAuditionNote>[3]>;

export type PianoRollInteractionRefs = {
    dragRef: RefObject<DragState>;
    paintNotesRef: RefObject<Set<string>>;
    auditionRef: RefObject<(() => void) | null>;
    /** R-A13: debounce timer for note-hover audition. */
    hoverTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
    hoverIntentRef: RefObject<PianoRollAuditionIntent | null>;
    /** R-A13: ID of the note currently under the debounce timer. */
    hoverNoteIdRef: RefObject<string | null>;
    /** Auto-stop timer for the audition the hover preview started. */
    previewStopTimerRef: RefObject<ReturnType<typeof setTimeout> | null>;
    /** Stop function for that audition, so unmount can end a sounding preview. */
    previewStopRef: RefObject<(() => void) | null>;
    pendingStampRef: RefObject<PianoRollPendingStamp | null>;
    // The cell the current click sequence stamped. A double-click on empty grid
    // lands its second click on that fresh note; the dblclick must not delete
    // it. Matched by cell, not id, because a frozen-take stamp is inserted
    // asynchronously and has no id here. The cell was empty when the sequence
    // began, so no earlier note can share it.
    stampedByClickRef: RefObject<{ pitch: number; beat: number } | null>;
    cancelLasso: () => boolean;
};

export type PianoRollNoteOwners = {
    clipId: string;
    targetClipId: string;
    notes: MidiNote[];
    openedClipNotes: Record<string, MidiNote[]> | undefined;
};

export type PianoRollInteractionTargets = {
    targetClipId: string;
    targetClipNotes: MidiNote[];
    owners: PianoRollNoteOwners;
};

export type PianoRollInteractionContext = {
    args: PianoRollInteractionArgs;
    refs: PianoRollInteractionRefs;
    targets: PianoRollInteractionTargets;
    ctxMenu: PianoRollMenu;
    setCtxMenu: Dispatch<SetStateAction<PianoRollMenu>>;
    hoverCursor: string;
    setHoverCursor: Dispatch<SetStateAction<string>>;
};

export type PianoRollInteractionState = {
    ctxMenu: PianoRollMenu;
    setCtxMenu: Dispatch<SetStateAction<PianoRollMenu>>;
    hoverCursor: string;
    setHoverCursor: Dispatch<SetStateAction<string>>;
};

/**
 * Build ownership maps from primary + secondary clip notes.
 * Returns noteToClip (noteId → clipId) and allNotesMap (noteId → MidiNote).
 */
export function buildNoteOwnershipMaps(
    notes: MidiNote[],
    clipId: string,
    openedClipNotes: Record<string, MidiNote[]> | undefined
): { noteToClip: Map<string, string>; allNotesMap: Map<string, MidiNote> } {
    const noteToClip = new Map<string, string>();
    const allNotesMap = new Map<string, MidiNote>();
    for (const node of notes) {
        allNotesMap.set(node.id, node);
        noteToClip.set(node.id, clipId);
    }
    if (openedClipNotes) {
        for (const [oid, ns] of Object.entries(openedClipNotes)) {
            for (const node of ns) {
                allNotesMap.set(node.id, node);
                noteToClip.set(node.id, oid);
            }
        }
    }
    return { noteToClip, allNotesMap };
}

// A frozen take redisplays a stamped row through the clip start, which misses
// the stamped beat by float noise on non-dyadic grids.
export function isStampedCell(
    note: Pick<MidiNote, 'pitch' | 'startBeat'>,
    stamped: { pitch: number; beat: number }
): boolean {
    return note.pitch === stamped.pitch && Math.abs(note.startBeat - stamped.beat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
}

type DragInit = Omit<DragState, '_prevDeltaBeat' | '_prevDeltaPitch'>;

export function createDragState(init: DragInit): DragState {
    return { ...init, _prevDeltaBeat: 0, _prevDeltaPitch: 0 };
}

export function resolveTrackIdForClip(clipId: string, defaultTrackId: string): string {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return defaultTrackId;
    }
    const track = tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    return track ? track.id : defaultTrackId;
}

export function resolveInteractionClipFloor(
    args: Pick<PianoRollInteractionArgs, 'clipId' | 'originBeat'>,
    ownerClipId: string
): number {
    if (ownerClipId === args.clipId) {
        return args.originBeat ?? 0;
    }
    return resolveClipBeatOriginForTracks(ownerClipId, trackStore.value?.tracks ?? []);
}

export function resolveInteractionSongGridOrigin(
    args: Pick<PianoRollInteractionArgs, 'clipId' | 'gridOriginBeat'>,
    ownerClipId: string
): number {
    if (ownerClipId === args.clipId && args.gridOriginBeat !== undefined) {
        return args.gridOriginBeat;
    }
    return resolveClipSongGridOriginForTracks(ownerClipId, trackStore.value?.tracks ?? []);
}

/**
 * Whole-clip note snapshot for undo closures: complete note objects — id and
 * every optional performance field — detached from the store array. Undo must
 * restore the exact prior notes, and a reconstruction from
 * pitch/start/duration/velocity would mint a new id and drop the rest.
 */
export function snapshotClipNotes(clipId: string) {
    return getNotesForClip(clipId).map((node) => structuredClone(node));
}

export function cloneMidiNote(node: MidiNote): MidiNote {
    return { ...node, id: node.id };
}

type PushEditedNoteUndoInput = {
    label: string;
    clipId: string;
    before: ReturnType<typeof snapshotClipNotes>;
    after: ReturnType<typeof snapshotClipNotes>;
    editedIds: readonly string[];
};

export function pushEditedNoteUndo(input: PushEditedNoteUndoInput): void {
    const { label, clipId, before, after, editedIds } = input;
    const beforeById = new Map(before.map((note) => [note.id, note]));
    const afterById = new Map(after.map((note) => [note.id, note]));
    const changed = editedIds.flatMap((id) => {
        const earlier = beforeById.get(id);
        const later = afterById.get(id);
        if (!earlier || !later) {
            throw new Error('Cannot capture MIDI note edit: target note is missing');
        }
        return valuesEqual(earlier, later) ? [] : [{ earlier, later }];
    });
    if (changed.length === 0) {
        return;
    }
    pushUndoEntry(
        label,
        () =>
            replaceMidiNotesIfUnchanged(
                clipId,
                changed.map(({ earlier, later }) => ({
                    expected: later,
                    replacement: earlier,
                }))
            ),
        () =>
            replaceMidiNotesIfUnchanged(
                clipId,
                changed.map(({ earlier, later }) => ({
                    expected: earlier,
                    replacement: later,
                }))
            )
    );
}

export function pushMembershipUndo(
    label: string,
    clips: readonly {
        clipId: string;
        before: ReturnType<typeof snapshotClipNotes>;
        after: ReturnType<typeof snapshotClipNotes>;
    }[]
): void {
    pushUndoEntry(
        label,
        () =>
            restoreMidiNoteMembershipIfUnchanged(
                clips.map(({ clipId, before, after }) => ({ clipId, expected: after, replacement: before }))
            ),
        () =>
            restoreMidiNoteMembershipIfUnchanged(
                clips.map(({ clipId, before, after }) => ({ clipId, expected: before, replacement: after }))
            )
    );
}

/**
 * Re-insert note objects that were captured whole (an undone deletion, or a
 * redo replaying a creation) without minting new ids: `addMidiNote` can only
 * rebuild a stripped 4-field copy, so identity never survives a round trip.
 */
export function appendNotesToClip(clipId: string, notes: ReturnType<typeof snapshotClipNotes>): void {
    setNotesForClip(clipId, [...getNotesForClip(clipId), ...notes]);
}

export function toContentX(scrollRef: RefObject<HTMLElement | null>, clientX: number, rect: DOMRect): number {
    return clientX - rect.left + (scrollRef.current?.scrollLeft ?? 0);
}

/** A press released within this many pixels of where it began, on each axis, is a click. */
export const CLICK_TOLERANCE_PX = 2;

/**
 * The selection box stops at the ruler, so a drag up from just under it stays the size of a click.
 * Only then does the pointer itself say the press was not one, and the pending note is dropped.
 */
export function dropStampIfRulerHeldPointer(
    ctx: PianoRollInteractionContext,
    drag: DragState,
    event: MouseEvent<HTMLCanvasElement>
): void {
    const canvas = ctx.args.canvasRef.current;
    if (!canvas) {
        return;
    }
    const rect = canvas.getBoundingClientRect();
    const x = toContentX(ctx.args.scrollRef, event.clientX, rect);
    const y = event.clientY - rect.top - getPianoRollRowTop(0);
    const firstShownY = ctx.args.scrollRef.current?.scrollTop ?? 0;
    const moved = Math.abs(x - drag.startX) > CLICK_TOLERANCE_PX || Math.abs(y - drag.startY) > CLICK_TOLERANCE_PX;
    if (y < firstShownY && moved) {
        ctx.refs.pendingStampRef.current = null;
    }
}

export function snapToGrid(gridSnap: number, value: number, gridOriginBeat = 0): number {
    if (gridSnap <= 0) {
        return value;
    }
    const origin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    return Math.round((value + origin) / gridSnap) * gridSnap - origin || 0;
}

/**
 * Start beat for a note created at the pointer: the grid cell containing
 * it. Moves and resizes snap relative deltas to the nearest line with
 * `snap`; placement must not, or a click in a cell's right half lands the
 * note in the next cell. The epsilon keeps a pointer exactly on a grid
 * line (0.3 / 0.1 is 2.9999999999999996) in the cell that starts there.
 */
export function cellStartAtPointer(gridSnap: number, value: number, gridOriginBeat = 0): number {
    if (gridSnap <= 0) {
        return value;
    }
    const origin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    return Math.floor((value + origin) / gridSnap + 1e-9) * gridSnap - origin || 0;
}

/**
 * R-A12: Snap a MIDI pitch to the nearest scale degree when constrainToScale is active.
 * When constrainToScale is false (or scale is chromatic), returns the pitch unchanged.
 */
export function snapPitchToScale(
    rawPitch: number,
    args: Pick<PianoRollInteractionArgs, 'constrainToScale' | 'scaleType' | 'scaleRoot'>
): number {
    if (!args.constrainToScale || args.scaleType === 'chromatic') {
        return rawPitch;
    }
    return quantizeMidiNoteToScale(rawPitch, args.scaleRoot, args.scaleType);
}

export function findProjectionForViewId(
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    id: string
): PianoRollTakeNotes | undefined {
    for (const projection of takeProjections?.values() ?? []) {
        if (projection.ownersByViewId.has(id)) {
            return projection;
        }
    }
    return undefined;
}

export function findBaseGapOwnerForViewId(
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    id: string
) {
    for (const projection of takeProjections?.values() ?? []) {
        const owner = projection.baseOwnersByViewId.get(id);
        if (owner) {
            return owner;
        }
    }
    return undefined;
}

export function storedNoteId(
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    viewId: string
): string {
    return findBaseGapOwnerForViewId(takeProjections, viewId)?.row.id ?? viewId;
}

export function editFrozenNote(
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined,
    id: string,
    change: Parameters<typeof editPianoRollTakeNote>[2]
): boolean {
    const projection = findProjectionForViewId(takeProjections, id);
    if (!projection) {
        return false;
    }
    void editPianoRollTakeNote(projection, id, change).catch((error) =>
        logger.warn('Could not edit selected MIDI take row', error)
    );
    return true;
}

export type InsertFrozenNoteInput = {
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined;
    ownerClipId: string;
    beat: number;
    pitch: number;
    duration: number;
    velocity: number;
    copiedNote?: MidiNote;
};

export function insertFrozenNote(input: InsertFrozenNoteInput): boolean {
    const projection = input.takeProjections?.get(input.ownerClipId);
    if (!projection?.insertOwnerAtBeat(input.beat)) {
        return false;
    }
    let copiedFields: Omit<MidiNote, 'id' | 'startBeat'> | undefined;
    if (input.copiedNote) {
        const { id: _copiedId, startBeat: _copiedBeat, recordingPassIndex: _copiedPass, ...fields } = input.copiedNote;
        copiedFields = fields;
    }
    void insertPianoRollTakeNote(projection, input.beat, {
        ...copiedFields,
        pitch: input.pitch,
        duration: input.duration,
        velocity: input.velocity,
    }).catch((error) => logger.warn('Could not insert selected MIDI take note', error));
    return true;
}

export function resolveInteractionTargets(args: PianoRollInteractionArgs): PianoRollInteractionTargets {
    // A9: every note-creation gesture — step input, chord stamp, paint, draw,
    // click-stamp — lands in the focused clip, because the clip slot's list
    // says "New notes go to" that clip. Each gesture's undo closures
    // must retract from this same target or undo would miss the clip the note
    // actually went to.
    //
    // A focus is only legal while its clip is open: the primary always is, a
    // secondary only while it appears in the opened clips' notes map. The
    // multi-selection behind `openedClipNotes` can drop the focused clip
    // without the primary changing (deselected or deleted in the arrangement),
    // and routing into a clip this roll no longer renders would hide every
    // created note, defeat paint dedupe against an empty list, and — for a
    // deleted clip — re-grow an orphan store entry. A stale focus therefore
    // falls back to the primary.
    const targetClipId =
        args.focusedClipId !== undefined &&
        (args.focusedClipId === args.clipId || args.openedClipNotes?.[args.focusedClipId] !== undefined)
            ? args.focusedClipId
            : args.clipId;
    // Gestures that consult the target clip's existing notes (paint dedupe,
    // paint undo snapshot) must read the target's own list: the primary's
    // `notes` prop describes only the primary clip.
    const targetClipNotes = targetClipId === args.clipId ? args.notes : (args.openedClipNotes?.[targetClipId] ?? []);
    const owners: PianoRollNoteOwners = {
        clipId: args.clipId,
        targetClipId,
        notes: args.notes,
        openedClipNotes: args.openedClipNotes,
    };
    return { targetClipId, targetClipNotes, owners };
}

type InteractionContextInput = {
    args: PianoRollInteractionArgs;
    refs: PianoRollInteractionRefs;
    targets: PianoRollInteractionTargets;
    ui: PianoRollInteractionState;
};

export function createInteractionContext(input: InteractionContextInput): PianoRollInteractionContext {
    return {
        args: input.args,
        refs: input.refs,
        targets: input.targets,
        ctxMenu: input.ui.ctxMenu,
        setCtxMenu: input.ui.setCtxMenu,
        hoverCursor: input.ui.hoverCursor,
        setHoverCursor: input.ui.setHoverCursor,
    };
}

export type { MouseEvent, KeyboardEvent };
