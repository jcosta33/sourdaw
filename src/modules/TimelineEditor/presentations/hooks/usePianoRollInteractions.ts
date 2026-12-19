/**
 * usePianoRollInteractions — Manages all pointer/keyboard gesture logic for
 * the PianoRoll editor: mouse-down/move/up, double-click, wheel zoom,
 * keyboard nudging, delete, step-input velocity, context menu, rubber-band
 * selection, lasso, and paint-mode draws.
 *
 * Extracted from PianoRoll.tsx to keep the view file focused on layout + rendering.
 */
import {
    type MouseEvent,
    type KeyboardEvent,
    type Dispatch,
    type SetStateAction,
    useRef,
    useEffect,
    useLayoutEffect,
    useEffectEvent,
    useState,
} from 'react';

import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { beginAudioPreviewIntent, playAuditionNote } from '#/modules/AudioEngine/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { stepRecordStore } from '#/modules/MIDI/stores';
import {
    addMidiNote,
    batchAddMidiNotes,
    getNotesForClip,
    removeMidiNote,
    moveMidiNote,
    removeNotesByIds,
    replaceMidiNotesIfUnchanged,
    restoreMidiNoteMembershipIfUnchanged,
    resizeMidiNote,
    setNoteVelocity,
    setNotesForClip,
    stampChord,
    joinNotes,
    legatoNotes,
    splitNoteAtBeat,
    stepRecordAdvance,
    stepRecordRetreat,
    stepRecordStepUp,
    stepRecordStepDown,
    stepRecordNoteOn,
    stepRecordNoteOff,
    type projectPianoRollTakeNotes,
} from '#/modules/MIDI/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { clampMidiData7 } from '#/utils/midiData';
import { quantizeMidiNoteToScale } from '#/utils/Music/MusicalScale';
import { valuesEqual } from '#/utils/structuralEquality';

import { type MidiNote } from '../../models/MidiNoteViewTypes';
import { readClipPlayheadBeat } from '../helpers/clipPlayheadBeat';
import { editPianoRollTakeNote, insertPianoRollTakeNote } from '../helpers/editPianoRollTakeNote';
import {
    RULER_HEIGHT,
    NOTE_INSET_X,
    getPaintedNoteWidth,
    type DragState,
    type PianoRollLassoPath,
    type PianoRollMenu,
    INITIAL_DRAG_STATE,
    getVisiblePitches,
    getPianoRollRowAtY,
    getPianoRollRowTop,
} from '../helpers/pianoRollConstants';
import { movePianoRollTakeRows } from '../helpers/pianoRollTakeRowActions';
import { keyClips, refuseNoteEditOnFrozenTrack, releaseClips } from '../helpers/refuseNoteEditOnFrozenTrack';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

/**
 * Build ownership maps from primary + secondary clip notes.
 * Returns noteToClip (noteId → clipId) and allNotesMap (noteId → MidiNote).
 */
function buildNoteOwnershipMaps(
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

/**
 * Velocity for a created note when the preferences store holds no value yet.
 * Mirrors `defaultPreferences.defaultVelocity`; the store normally supplies
 * the user's Default Velocity preference.
 */
const FALLBACK_NOTE_VELOCITY = 100;

/**
 * Default Velocity preference for every note created without an explicit
 * velocity — step entry, chord stamp, paint, click stamp, and drag draw.
 * Read at gesture time so a preference edit reaches the next created note
 * without re-mounting the editor.
 */
const getDefaultNoteVelocity = (): number => preferencesStore.value?.defaultVelocity ?? FALLBACK_NOTE_VELOCITY;

/**
 * Whether this runtime is macOS, where Ctrl+left-click is a context-menu
 * gesture. Other platforms (and an unavailable/empty platform string) keep it
 * as an ordinary primary press.
 */
function isMacPlatform(): boolean {
    return typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
}

// A frozen take redisplays a stamped row through the clip start, which misses
// the stamped beat by float noise on non-dyadic grids.
const isStampedCell = (
    note: Pick<MidiNote, 'pitch' | 'startBeat'>,
    stamped: { pitch: number; beat: number }
): boolean =>
    note.pitch === stamped.pitch && Math.abs(note.startBeat - stamped.beat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;

function resolveTrackIdForClip(clipId: string, defaultTrackId: string): string {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return defaultTrackId;
    }
    const track = tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    return track ? track.id : defaultTrackId;
}

/**
 * Whole-clip note snapshot for undo closures: complete note objects — id and
 * every optional performance field — detached from the store array. Undo must
 * restore the exact prior notes, and a reconstruction from
 * pitch/start/duration/velocity would mint a new id and drop the rest.
 */
function snapshotClipNotes(clipId: string) {
    return getNotesForClip(clipId).map((node) => structuredClone(node));
}

function pushEditedNoteUndo(
    label: string,
    clipId: string,
    before: ReturnType<typeof snapshotClipNotes>,
    after: ReturnType<typeof snapshotClipNotes>,
    editedIds: readonly string[]
): void {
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

function pushMembershipUndo(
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
function appendNotesToClip(clipId: string, notes: ReturnType<typeof snapshotClipNotes>): void {
    setNotesForClip(clipId, [...getNotesForClip(clipId), ...notes]);
}

type PianoRollChordType =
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

type InteractionArgs = {
    canvasRef: React.RefObject<HTMLCanvasElement | null>;
    /**
     * The `overflow-auto` scroll container around the canvas. The canvas covers
     * the viewport, not the arrangement, so its own box tells you nothing about
     * which beats are under it — `scrollLeft` does. Every pointer position is
     * turned into content space through `contentX` below.
     */
    scrollRef: React.RefObject<HTMLElement | null>;
    clipId: string;
    trackId: string;
    notes: MidiNote[];
    /** A9: notes from all simultaneously-open clips, keyed by clip ID */
    openedClipNotes?: Record<string, MidiNote[]>;
    /** Selected occurrences keep their view IDs separate from immutable source row IDs. */
    takeProjections?: ReadonlyMap<string, PianoRollTakeNotes>;
    /** A9: which clip receives newly drawn notes */
    focusedClipId?: string;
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
    drawPreviewRef: React.RefObject<{ beat: number; pitch: number; duration: number } | null>;
    rubberBandRef: React.RefObject<{ x: number; y: number; w: number; h: number } | null>;
    lassoPathRef: React.RefObject<PianoRollLassoPath | null>;
    dragPreviewRef: React.RefObject<{
        noteIds: Set<string>;
        beatDelta: number;
        pitchDelta: number;
        isDuplicate?: boolean;
        durationOverride?: Map<string, number>;
        beatOverride?: Map<string, { beat: number; duration: number }>;
    } | null>;
};

type InteractionHandlers = {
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

export function usePianoRollInteractions(args: InteractionArgs): InteractionHandlers {
    const {
        canvasRef,
        scrollRef,
        clipId,
        trackId,
        notes,
        openedClipNotes,
        takeProjections,
        focusedClipId,
        beatWidth,
        rowHeight,
        gridSnap,
        scaleType,
        scaleRoot,
        isFolded,
        stepInput,
        stepBeat,
        setStepBeat,
        chordMode,
        chordType,
        paintMode,
        lassoMode,
        selectedNoteIds,
        setSelectedNoteIds,
        setZoom,
        draw,
        constrainToScale,
        notePreviewEnabled,
        drawPreviewRef,
        rubberBandRef,
        lassoPathRef,
        dragPreviewRef,
    } = args;

    const dragRef = useRef<DragState>({ ...INITIAL_DRAG_STATE });
    const paintNotesRef = useRef<Set<string>>(new Set());
    const previousRowHeightRef = useRef(rowHeight);
    useLayoutEffect(() => {
        const ratio = rowHeight / previousRowHeightRef.current;
        previousRowHeightRef.current = rowHeight;
        if (ratio === 1) {
            return;
        }
        dragRef.current.startY *= ratio;
        if (lassoPathRef.current) {
            lassoPathRef.current = lassoPathRef.current.map((point) => ({ x: point.x, y: point.y * ratio }));
        }
        const band = rubberBandRef.current;
        if (band) {
            rubberBandRef.current = { ...band, y: band.y * ratio, h: band.h * ratio };
        }
    }, [rowHeight, rubberBandRef, lassoPathRef]);
    const auditionRef = useRef<(() => void) | null>(null);
    /** R-A13: debounce timer for note-hover audition. */
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const hoverIntentRef = useRef<NonNullable<Parameters<typeof playAuditionNote>[3]> | null>(null);
    /** R-A13: ID of the note currently under the debounce timer. */
    const hoverNoteIdRef = useRef<string | null>(null);
    /** Auto-stop timer for the audition the hover preview started. */
    const previewStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** Stop function for that audition, so unmount can end a sounding preview. */
    const previewStopRef = useRef<(() => void) | null>(null);
    // Default drag in empty area starts a rubber-band selection (DAW
    // convention). A click without drag still stamps a note at the clicked
    // grid cell; we stash the intended pitch/beat here so the mouse-up handler
    // can commit a stamp when no meaningful drag occurred.
    const pendingStampRef = useRef<{
        pitch: number;
        beat: number;
        chord?: { type: PianoRollChordType; clipId: string; duration: number };
    } | null>(null);
    // The cell the current click sequence stamped. A double-click on empty grid
    // lands its second click on that fresh note; the dblclick must not delete
    // it. Matched by cell, not id, because a frozen-take stamp is inserted
    // asynchronously and has no id here. The cell was empty when the sequence
    // began, so no earlier note can share it.
    const stampedByClickRef = useRef<{ pitch: number; beat: number } | null>(null);

    const cancelLasso = (): boolean => {
        if (dragRef.current.mode !== 'lasso') {
            return false;
        }
        lassoPathRef.current = null;
        pendingStampRef.current = null;
        dragRef.current = INITIAL_DRAG_STATE;
        return true;
    };

    // A context-menu press (or its later contextmenu event) abandons an armed
    // primary gesture so the primary release cannot commit it. Idle presses
    // stay redraw-free; paint keeps its state because its notes are already
    // written and mouseup owns the Paint N notes undo entry.
    const abandonArmedPrimaryGesture = (): void => {
        if (dragRef.current.mode === 'none' || dragRef.current.mode === 'paint') {
            return;
        }
        pendingStampRef.current = null;
        rubberBandRef.current = null;
        dragPreviewRef.current = null;
        drawPreviewRef.current = null;
        if (auditionRef.current) {
            auditionRef.current();
            auditionRef.current = null;
        }
        dragRef.current = { ...INITIAL_DRAG_STATE };
        draw();
    };

    const cancelLassoOnWindowBlur = useEffectEvent(cancelLasso);
    useEffect(() => {
        const onBlur = (): void => {
            cancelLassoOnWindowBlur();
        };
        window.addEventListener('blur', onBlur);
        return () => {
            window.removeEventListener('blur', onBlur);
            cancelLassoOnWindowBlur();
        };
    }, []);

    const [ctxMenu, setCtxMenu] = useState<PianoRollMenu>(null);
    const [hoverCursor, setHoverCursor] = useState<string>('crosshair');

    // A9: every note-creation gesture — step input, chord stamp, paint, draw,
    // click-stamp — lands in the focused clip, because the toolbar selector
    // promises "Focused clip for note input". Each gesture's undo closures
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
        focusedClipId !== undefined && (focusedClipId === clipId || openedClipNotes?.[focusedClipId] !== undefined)
            ? focusedClipId
            : clipId;
    // Gestures that consult the target clip's existing notes (paint dedupe,
    // paint undo snapshot) must read the target's own list: the primary's
    // `notes` prop describes only the primary clip.
    const targetClipNotes = targetClipId === clipId ? notes : (openedClipNotes?.[targetClipId] ?? []);
    const owners = { clipId, targetClipId, notes, openedClipNotes };

    const projectionForViewId = (id: string): PianoRollTakeNotes | undefined => {
        for (const projection of takeProjections?.values() ?? []) {
            if (projection.ownersByViewId.has(id)) {
                return projection;
            }
        }
        return undefined;
    };

    const baseGapOwnerForViewId = (id: string) => {
        for (const projection of takeProjections?.values() ?? []) {
            const owner = projection.baseOwnersByViewId.get(id);
            if (owner) {
                return owner;
            }
        }
        return undefined;
    };

    const storedNoteId = (viewId: string): string => baseGapOwnerForViewId(viewId)?.row.id ?? viewId;

    const editFrozen = (id: string, change: Parameters<typeof editPianoRollTakeNote>[2]): boolean => {
        const projection = projectionForViewId(id);
        if (!projection) {
            return false;
        }
        void editPianoRollTakeNote(projection, id, change).catch((error) =>
            logger.warn('Could not edit selected MIDI take row', error)
        );
        return true;
    };

    const insertFrozen = (
        ownerClipId: string,
        beat: number,
        pitch: number,
        duration: number,
        velocity: number,
        copiedNote?: MidiNote
    ): boolean => {
        const projection = takeProjections?.get(ownerClipId);
        if (!projection?.insertOwnerAtBeat(beat)) {
            return false;
        }
        let copiedFields: Omit<MidiNote, 'id' | 'startBeat'> | undefined;
        if (copiedNote) {
            const { id: _copiedId, startBeat: _copiedBeat, recordingPassIndex: _copiedPass, ...fields } = copiedNote;
            copiedFields = fields;
        }
        void insertPianoRollTakeNote(projection, beat, { ...copiedFields, pitch, duration, velocity }).catch((error) =>
            logger.warn('Could not insert selected MIDI take note', error)
        );
        return true;
    };

    // ── Wheel: ctrl/cmd zooms the editor, and carries trackpad pinch ──
    //
    // Chromium reports a trackpad pinch as a ctrl-modified `wheel` event, so
    // the modifier branch below is the pinch path. The WebKit
    // `gesturestart`/`gesturechange`/`gestureend` trio that used to sit here is
    // never dispatched by any renderer this app ships on.
    //
    // Registered imperatively and non-passively, mirroring `useTimelineGestures`
    // on the arrangement canvas. React attaches `wheel` at its root container
    // with `{ passive: true }`, so a `preventDefault()` inside a JSX `onWheel`
    // prop is inert and the browser applies its own ctrl+wheel *page* zoom on
    // top of the editor zoom.
    //
    // Only the modifier branch cancels the default. Plain and shift+wheel are
    // left to the surrounding `overflow-auto` scroll container — the browser
    // already scrolls it vertically and, with shift, horizontally — and the
    // container's own `onScroll` reports the position (PianoRoll's
    // `onScrollChange`); this hook keeps no scroll state.
    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return undefined;
        }
        const onWheel = (event: WheelEvent): void => {
            if (event.ctrlKey || event.metaKey) {
                event.preventDefault();
                const isPinch = Math.abs(event.deltaY) < 10;
                const sensitivity = isPinch ? 0.008 : 0.002;
                setZoom((prev) => Math.max(0.25, Math.min(4, prev - event.deltaY * sensitivity)));
            }
        };
        canvas.addEventListener('wheel', onWheel, { passive: false });
        return () => {
            canvas.removeEventListener('wheel', onWheel);
        };
    }, [canvasRef, setZoom]);

    // Closing the clip view while a hover preview is pending (or sounding) must
    // not fire `playAuditionNote` into an editor that no longer exists: the
    // stray note has no visible source and nothing left to stop it. Cancel the
    // pending debounce, and stop every audition this hook started — the hover
    // preview above, and a note still held from a mousedown whose mouseup will
    // never arrive on an unmounted canvas.
    useEffect(() => {
        return () => {
            if (hoverTimerRef.current !== null) {
                clearTimeout(hoverTimerRef.current);
                hoverTimerRef.current = null;
            }
            hoverIntentRef.current?.release();
            hoverIntentRef.current = null;
            hoverNoteIdRef.current = null;
            if (previewStopTimerRef.current !== null) {
                clearTimeout(previewStopTimerRef.current);
                previewStopTimerRef.current = null;
            }
            previewStopRef.current?.();
            previewStopRef.current = null;
            auditionRef.current?.();
            auditionRef.current = null;
        };
    }, []);

    // ── Helpers ───────────────────────────────────────────────────────
    /**
     * Pointer clientX → content-space x, in pixels from beat 0.
     *
     * The canvas is viewport-sized and pinned to the left edge of the content
     * area, so `clientX - rect.left` is a position within the *visible slice*,
     * not within the arrangement. Everything downstream — hit testing, drag
     * deltas, the rubber band, the stamped beat, the context-menu beat — works
     * in content space, so the scroll offset is added exactly once, here.
     * Every caller that reads `getBoundingClientRect()` must go through this.
     */
    const contentX = (clientX: number, rect: DOMRect): number =>
        clientX - rect.left + (scrollRef.current?.scrollLeft ?? 0);

    const snap = (value: number): number => {
        if (gridSnap <= 0) {
            return value;
        }
        return Math.round(value / gridSnap) * gridSnap;
    };

    /**
     * Start beat for a note created at the pointer: the grid cell containing
     * it. Moves and resizes snap relative deltas to the nearest line with
     * `snap`; placement must not, or a click in a cell's right half lands the
     * note in the next cell. The epsilon keeps a pointer exactly on a grid
     * line (0.3 / 0.1 is 2.9999999999999996) in the cell that starts there.
     */
    const cellStartAtPointer = (value: number): number => {
        if (gridSnap <= 0) {
            return value;
        }
        return Math.floor(value / gridSnap + 1e-9) * gridSnap;
    };

    /**
     * R-A12: Snap a MIDI pitch to the nearest scale degree when constrainToScale is active.
     * When constrainToScale is false (or scale is chromatic), returns the pitch unchanged.
     */
    const snapToScalePitch = (rawPitch: number): number => {
        if (!constrainToScale || scaleType === 'chromatic') {
            return rawPitch;
        }
        return quantizeMidiNoteToScale(rawPitch, scaleRoot, scaleType);
    };

    const hitTest = (
        x: number,
        y: number
    ): { note: MidiNote; edge: 'body' | 'left' | 'right'; ownerClipId: string } | null => {
        const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);
        // O(1) pitch→row lookup instead of indexOf per note
        const pitchToRow = new Map<number, number>();
        for (let index = 0; index < visiblePitches.length; index++) {
            pitchToRow.set(visiblePitches[index]!, index);
        }

        const testNoteList = (noteList: MidiNote[], ownerClipId: string) => {
            for (let index = noteList.length - 1; index >= 0; index--) {
                const note = noteList[index]!;
                const row = pitchToRow.get(note.pitch) ?? -1;
                if (row === -1) {
                    continue;
                }
                const nx = note.startBeat * beatWidth;
                const ny = row * rowHeight;
                const nw = note.duration * beatWidth;
                const paintedLeft = nx + NOTE_INSET_X;
                const paintedWidth = getPaintedNoteWidth(nw);
                const paintedRight = paintedLeft + paintedWidth;
                const edgeWidth = Math.min(8, paintedWidth / 4);
                if (x >= nx && x <= Math.max(nx + nw, paintedRight) && y >= ny && y <= ny + rowHeight) {
                    if (x <= paintedLeft + edgeWidth) {
                        return { note, edge: 'left' as const, ownerClipId };
                    }
                    if (x >= paintedRight - edgeWidth) {
                        return { note, edge: 'right' as const, ownerClipId };
                    }
                    return { note, edge: 'body' as const, ownerClipId };
                }
            }
            return null;
        };

        // Hit-test in reverse paint order so the topmost visibly painted note
        // wins. The renderer draws secondary opened clips first (in
        // openedClipIds order, later clip on top) and the primary clip's notes
        // last of all, so the primary is tested first and secondary clips are
        // tested last-opened first.
        const primaryHit = testNoteList(notes, clipId);
        if (primaryHit) {
            return primaryHit;
        }

        // A9: also check notes from secondary open clips
        if (openedClipNotes) {
            const openedEntries = Object.entries(openedClipNotes);
            for (let entryIndex = openedEntries.length - 1; entryIndex >= 0; entryIndex--) {
                const [openedId, openedNotes] = openedEntries[entryIndex]!;
                if (openedId === clipId) {
                    continue;
                }
                const hit = testNoteList(openedNotes, openedId);
                if (hit) {
                    return hit;
                }
            }
        }

        return null;
    };

    const preparePendingStamp = (pitch: number, beat: number): void => {
        pendingStampRef.current = { pitch, beat };
        const auditionTrackId = resolveTrackIdForClip(targetClipId, trackId);
        auditionRef.current = playAuditionNote(auditionTrackId, pitch, getDefaultNoteVelocity());
    };

    const commitPendingChord = (pending: NonNullable<typeof pendingStampRef.current>): void => {
        const chord = pending.chord;
        if (!chord) {
            return;
        }
        const { pitch, beat } = pending;
        const created = stampChord(chord.clipId, pitch, beat, chord.duration, getDefaultNoteVelocity(), chord.type);
        if (created.length === 0) {
            return;
        }
        stampedByClickRef.current = { pitch, beat };
        const createdIds = created.map((note) => note.id);
        pushUndoEntry(
            `Stamp ${chord.type} chord`,
            () => removeNotesByIds(chord.clipId, createdIds),
            () => appendNotesToClip(chord.clipId, created)
        );
        setSelectedNoteIds(new Set(createdIds));
    };

    // ── Mouse handlers ───────────────────────────────────────────────
    const handleMouseDown = (event: MouseEvent<HTMLCanvasElement>): void => {
        if (dragRef.current.mode === 'lasso') {
            return;
        }
        // R-A13: cancel hover preview timer on mousedown
        if (hoverTimerRef.current !== null) {
            clearTimeout(hoverTimerRef.current);
            hoverTimerRef.current = null;
        }
        hoverIntentRef.current?.release();
        hoverIntentRef.current = null;
        hoverNoteIdRef.current = null;
        if (event.detail < 2) {
            stampedByClickRef.current = null;
        }

        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        // Only a primary press may start a pointer gesture. On macOS,
        // Ctrl+left-click is the context-menu gesture and must not start one;
        // elsewhere it remains an ordinary primary press. Other non-primary
        // presses may select the note under the cursor for the context menu,
        // but must not arm a drag/resize/duplicate, audition, or empty-space
        // stamp.
        const primaryPress = event.button === 0 && !(event.ctrlKey && isMacPlatform());
        if (!primaryPress) {
            abandonArmedPrimaryGesture();
        }
        const rect = canvas.getBoundingClientRect();
        const x = contentX(event.clientX, rect);
        const rawY = event.clientY - rect.top;
        if (rawY < RULER_HEIGHT) {
            return;
        }
        const noteY = rawY - getPianoRollRowTop(0);
        const hit = hitTest(x, noteY);

        if (hit) {
            if (event.shiftKey) {
                setSelectedNoteIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(hit.note.id)) {
                        next.delete(hit.note.id);
                    } else {
                        next.add(hit.note.id);
                    }
                    return next;
                });
                return;
            }
            if (!selectedNoteIds.has(hit.note.id)) {
                setSelectedNoteIds(new Set([hit.note.id]));
            }
            if (!primaryPress) {
                return;
            }
            if (hit.edge === 'left') {
                dragRef.current = {
                    mode: 'resize-left',
                    noteId: hit.note.id,
                    ownerClipId: hit.ownerClipId,
                    startX: x,
                    startY: noteY,
                    origBeat: hit.note.startBeat,
                    origPitch: hit.note.pitch,
                    origDuration: hit.note.duration,
                    _prevDeltaBeat: 0,
                    _prevDeltaPitch: 0,
                };
            } else if (hit.edge === 'right') {
                dragRef.current = {
                    mode: 'resize-right',
                    noteId: hit.note.id,
                    ownerClipId: hit.ownerClipId,
                    startX: x,
                    startY: noteY,
                    origBeat: hit.note.startBeat,
                    origPitch: hit.note.pitch,
                    origDuration: hit.note.duration,
                    _prevDeltaBeat: 0,
                    _prevDeltaPitch: 0,
                };
            } else {
                const auditionTrackId = resolveTrackIdForClip(hit.ownerClipId, trackId);
                auditionRef.current = playAuditionNote(auditionTrackId, hit.note.pitch, hit.note.velocity);
                dragRef.current = {
                    mode: event.altKey ? 'duplicate' : 'move',
                    noteId: hit.note.id,
                    ownerClipId: hit.ownerClipId,
                    startX: x,
                    startY: noteY,
                    origBeat: hit.note.startBeat,
                    origPitch: hit.note.pitch,
                    origDuration: hit.note.duration,
                    _prevDeltaBeat: 0,
                    _prevDeltaPitch: 0,
                };
            }
        } else {
            if (!primaryPress) {
                return;
            }
            if (event.altKey) {
                if (!event.shiftKey) {
                    setSelectedNoteIds(new Set());
                }
                rubberBandRef.current = { x, y: noteY, w: 0, h: 0 };
                dragRef.current = {
                    mode: 'rubber-band',
                    noteId: null,
                    startX: x,
                    startY: noteY,
                    origBeat: 0,
                    origPitch: 0,
                    origDuration: 0,
                    _prevDeltaBeat: 0,
                    _prevDeltaPitch: 0,
                };
                // Alt-drag is the explicit select-only gesture; never stamp on release.
                pendingStampRef.current = null;
                return;
            } else if (lassoMode) {
                lassoPathRef.current = [{ x, y: noteY }];
                pendingStampRef.current = null;
                setSelectedNoteIds(new Set());
                dragRef.current = {
                    mode: 'lasso',
                    noteId: null,
                    startX: x,
                    startY: noteY,
                    origBeat: 0,
                    origPitch: 0,
                    origDuration: 0,
                    _prevDeltaBeat: 0,
                    _prevDeltaPitch: 0,
                };
                return;
            }

            const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);
            const row = getPianoRollRowAtY(rawY, visiblePitches.length, rowHeight);
            if (row !== null) {
                // R-A12: snap to nearest scale degree when constrainToScale is active
                const pitch = snapToScalePitch(visiblePitches[row]!);
                if (pitch >= 0 && pitch < 128) {
                    if ((stepInput || (paintMode && !chordMode)) && refuseNoteEditOnFrozenTrack([targetClipId])) {
                        return;
                    }
                    if (stepInput) {
                        if (!insertFrozen(targetClipId, stepBeat, pitch, gridSnap, getDefaultNoteVelocity())) {
                            const note = addMidiNote(targetClipId, pitch, stepBeat, gridSnap, getDefaultNoteVelocity());
                            pushUndoEntry(
                                'Add MIDI note',
                                () => removeMidiNote(targetClipId, note.id),
                                () => appendNotesToClip(targetClipId, [note])
                            );
                        }
                        setStepBeat((prev) => prev + gridSnap);
                        setSelectedNoteIds(new Set());
                    } else if (paintMode && !chordMode) {
                        const beat = cellStartAtPointer(x / beatWidth);
                        stampedByClickRef.current = { pitch, beat };
                        if (insertFrozen(targetClipId, beat, pitch, gridSnap, getDefaultNoteVelocity())) {
                            setSelectedNoteIds(new Set());
                            return;
                        }
                        const note = addMidiNote(targetClipId, pitch, beat, gridSnap, getDefaultNoteVelocity());
                        paintNotesRef.current = new Set([note.id]);
                        dragRef.current = {
                            mode: 'paint',
                            noteId: null,
                            startX: x,
                            startY: noteY,
                            origBeat: beat,
                            origPitch: pitch,
                            origDuration: gridSnap,
                            _prevDeltaBeat: 0,
                            _prevDeltaPitch: 0,
                        };
                        setSelectedNoteIds(new Set());
                    } else {
                        // Default empty-area drag is a rubber-band selection. If the user
                        // clicks without dragging (mouse-up without passing the movement
                        // threshold), the stashed `pendingStampRef` tells `handleMouseUp`
                        // to stamp a note at this grid cell — single-click-creates-a-note
                        // affordance preserved.
                        // The stamp will land in targetClipId, so its preview
                        // must sound that clip's track instrument — a focused
                        // clip on another track would otherwise audition
                        // through the primary's instrument.
                        const beat = cellStartAtPointer(x / beatWidth);
                        if (chordMode) {
                            pendingStampRef.current = {
                                pitch,
                                beat,
                                chord: { type: chordType, clipId: targetClipId, duration: gridSnap },
                            };
                        } else {
                            preparePendingStamp(pitch, beat);
                        }
                        rubberBandRef.current = { x, y: noteY, w: 0, h: 0 };
                        dragRef.current = {
                            mode: 'rubber-band',
                            noteId: null,
                            startX: x,
                            startY: noteY,
                            origBeat: beat,
                            origPitch: pitch,
                            origDuration: gridSnap,
                            _prevDeltaBeat: 0,
                            _prevDeltaPitch: 0,
                        };
                    }
                }
            }
        }
    };

    const handleMouseMove = (event: MouseEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        if (drag.mode === 'none') {
            const canvas = canvasRef.current;
            if (!canvas) {
                return;
            }
            const rect = canvas.getBoundingClientRect();
            const hx = contentX(event.clientX, rect);
            const hy = event.clientY - rect.top - getPianoRollRowTop(0);
            if (hy >= 0) {
                const hit = hitTest(hx, hy);
                setHoverCursor(
                    (() => {
                        if (!hit) {
                            return 'crosshair';
                        }
                        if (hit.edge === 'body') {
                            return 'grab';
                        }
                        return 'ew-resize';
                    })()
                );

                // R-A13: note preview on hover — debounce 200ms, fire playAuditionNote
                if (notePreviewEnabled && hit?.edge === 'body') {
                    if (hoverNoteIdRef.current !== hit.note.id) {
                        // Moved to a different note — clear existing timer and start fresh
                        if (hoverTimerRef.current !== null) {
                            clearTimeout(hoverTimerRef.current);
                        }
                        hoverIntentRef.current?.release();
                        const intent = beginAudioPreviewIntent();
                        hoverIntentRef.current = intent;
                        hoverNoteIdRef.current = hit.note.id;
                        const abort = () => {
                            clearTimeout(timer);
                            if (hoverIntentRef.current === intent) {
                                hoverIntentRef.current = null;
                                hoverTimerRef.current = null;
                            }
                        };
                        const timer = setTimeout(() => {
                            intent.signal.removeEventListener('abort', abort);
                            if (hoverIntentRef.current === intent) {
                                hoverIntentRef.current = null;
                                hoverTimerRef.current = null;
                            }
                            if (!intent.isCurrent()) {
                                return;
                            }
                            const auditionTrackId = resolveTrackIdForClip(hit.ownerClipId, trackId);
                            const stopNote = playAuditionNote(
                                auditionTrackId,
                                hit.note.pitch,
                                hit.note.velocity,
                                intent
                            );
                            const stop = () => {
                                try {
                                    stopNote();
                                } finally {
                                    intent.release();
                                }
                            };
                            previewStopRef.current = stop;
                            const stopTimer = setTimeout(() => {
                                if (previewStopTimerRef.current === stopTimer) {
                                    previewStopTimerRef.current = null;
                                }
                                if (previewStopRef.current === stop) {
                                    previewStopRef.current = null;
                                }
                                stop();
                            }, 500);
                            previewStopTimerRef.current = stopTimer;
                        }, 200);
                        hoverTimerRef.current = timer;
                        intent.signal.addEventListener('abort', abort, { once: true });
                        if (!intent.isCurrent()) {
                            abort();
                        }
                    }
                } else {
                    // No note under cursor — clear timer
                    if (hoverTimerRef.current !== null) {
                        clearTimeout(hoverTimerRef.current);
                        hoverTimerRef.current = null;
                    }
                    hoverIntentRef.current?.release();
                    hoverIntentRef.current = null;
                    hoverNoteIdRef.current = null;
                }
            } else {
                setHoverCursor('crosshair');
                if (hoverTimerRef.current !== null) {
                    clearTimeout(hoverTimerRef.current);
                    hoverTimerRef.current = null;
                }
                hoverIntentRef.current?.release();
                hoverIntentRef.current = null;
                hoverNoteIdRef.current = null;
            }
            return;
        }

        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const x = contentX(event.clientX, rect);
        const noteY = event.clientY - rect.top - getPianoRollRowTop(0);

        if (drag.mode === 'rubber-band') {
            rubberBandRef.current = {
                x: Math.min(drag.startX, x),
                y: Math.min(drag.startY, noteY),
                w: Math.abs(x - drag.startX),
                h: Math.abs(noteY - drag.startY),
            };
            draw();
            return;
        }

        if (drag.mode === 'lasso') {
            lassoPathRef.current?.push({ x, y: noteY });
            return;
        }

        if (drag.mode === 'paint') {
            const currentBeat = cellStartAtPointer(x / beatWidth);
            const lowBeat = Math.min(drag.origBeat, currentBeat);
            const highBeat = Math.max(drag.origBeat, currentBeat);
            for (let b = lowBeat; b <= highBeat; b += gridSnap) {
                const snappedB = snap(b);
                // Dedupe against the clip being painted into, or a pass back
                // over crossed cells would double-add into the focused clip.
                const exists = targetClipNotes.some(
                    (node) => Math.abs(node.startBeat - snappedB) < 0.001 && node.pitch === drag.origPitch
                );
                if (!exists) {
                    if (insertFrozen(targetClipId, snappedB, drag.origPitch, gridSnap, getDefaultNoteVelocity())) {
                        continue;
                    }
                    const note = addMidiNote(
                        targetClipId,
                        drag.origPitch,
                        snappedB,
                        gridSnap,
                        getDefaultNoteVelocity()
                    );
                    paintNotesRef.current.add(note.id);
                }
            }
            return;
        }

        if (!drag.noteId && drag.mode !== 'draw') {
            return;
        }

        if (drag.mode === 'draw') {
            const currentBeat = snap(x / beatWidth);
            drawPreviewRef.current = {
                beat: drag.origBeat,
                pitch: drag.origPitch,
                duration: Math.max(gridSnap, currentBeat - drag.origBeat),
            };
            draw();
        } else if (drag.mode === 'move' || drag.mode === 'duplicate') {
            const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);
            const deltaBeat = snap((x - drag.startX) / beatWidth);
            const deltaRow = Math.round((noteY - drag.startY) / rowHeight);
            const anchorOrigRow = visiblePitches.indexOf(drag.origPitch);
            let targetPitch = drag.origPitch;
            if (anchorOrigRow !== -1) {
                const anchorNewRow = Math.max(0, Math.min(visiblePitches.length - 1, anchorOrigRow + deltaRow));
                targetPitch = visiblePitches[anchorNewRow]!;
            }
            const deltaPitch = targetPitch - drag.origPitch;
            const idsToMove =
                selectedNoteIds.size > 0 && selectedNoteIds.has(drag.noteId!)
                    ? selectedNoteIds
                    : new Set([drag.noteId!]);
            // Update ephemeral drag preview ref and redraw canvas directly —
            // no midiStore mutation during drag (eliminates 60Hz CRDT writes + React re-renders)
            dragPreviewRef.current = {
                noteIds: idsToMove,
                beatDelta: deltaBeat,
                pitchDelta: deltaPitch,
                isDuplicate: drag.mode === 'duplicate',
            };
            dragRef.current._prevDeltaBeat = deltaBeat;
            dragRef.current._prevDeltaPitch = deltaPitch;
            draw();
        } else if (drag.mode === 'resize-left') {
            const deltaBeat = snap((x - drag.startX) / beatWidth);
            const minimumDuration = Math.min(gridSnap, drag.origDuration);
            const latestStart = drag.origBeat + (drag.origDuration - minimumDuration);
            const clampedBeat = Math.min(Math.max(0, drag.origBeat + deltaBeat), latestStart);
            const duration = drag.origDuration + (drag.origBeat - clampedBeat);
            const beatOverride = new Map([[drag.noteId!, { beat: clampedBeat, duration }]]);
            dragPreviewRef.current = { noteIds: new Set([drag.noteId!]), beatDelta: 0, pitchDelta: 0, beatOverride };
            draw();
        } else if (drag.mode === 'resize-right') {
            const deltaBeat = snap((x - drag.startX) / beatWidth);
            const newDuration = Math.max(Math.min(gridSnap, drag.origDuration), drag.origDuration + deltaBeat);
            const durationOverride = new Map([[drag.noteId!, newDuration]]);
            dragPreviewRef.current = {
                noteIds: new Set([drag.noteId!]),
                beatDelta: 0,
                pitchDelta: 0,
                durationOverride,
            };
            draw();
        }
    };

    const handleMouseUp = (event: MouseEvent<HTMLCanvasElement>): void => {
        const drag = dragRef.current;
        // On Windows/Linux the context menu opens after the button 2 mouseup,
        // so a non-primary release must not commit an armed primary gesture.
        // Paint is the exception: its notes are already written and mouseup
        // owns the undo entry that retracts them.
        if (event.button !== 0 && drag.mode !== 'paint') {
            return;
        }
        if (auditionRef.current) {
            auditionRef.current();
            auditionRef.current = null;
        }

        const writtenClips = releaseClips(drag, { dragPreviewRef, pendingStampRef, rubberBandRef }, owners);
        if (refuseNoteEditOnFrozenTrack(writtenClips)) {
            dragPreviewRef.current = null;
            pendingStampRef.current = null;
            rubberBandRef.current = null;
            dragRef.current = { ...INITIAL_DRAG_STATE, mode: 'none' };
            draw();
            return;
        }

        if (drag.mode === 'rubber-band') {
            const rb = rubberBandRef.current;
            const meaningfulDrag = rb !== null && (rb.w > 2 || rb.h > 2);
            const pendingStamp = pendingStampRef.current;

            if (meaningfulDrag) {
                const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);
                const hitIds = new Set<string>();
                const testRubberBand = (noteList: MidiNote[]): void => {
                    for (const note of noteList) {
                        const row = visiblePitches.indexOf(note.pitch);
                        if (row === -1) {
                            continue;
                        }
                        const nx = note.startBeat * beatWidth;
                        const ny = row * rowHeight;
                        const nw = note.duration * beatWidth;
                        if (nx + nw > rb.x && nx < rb.x + rb.w && ny + rowHeight > rb.y && ny < rb.y + rb.h) {
                            hitIds.add(note.id);
                        }
                    }
                };
                testRubberBand(notes);
                if (openedClipNotes) {
                    for (const [oid, openedNotes] of Object.entries(openedClipNotes)) {
                        if (oid === clipId) {
                            continue;
                        }
                        testRubberBand(openedNotes);
                    }
                }
                setSelectedNoteIds(event.shiftKey ? (prev) => new Set([...prev, ...hitIds]) : hitIds);
            } else if (pendingStamp?.chord) {
                if (event.type === 'mouseup') {
                    if (pendingStamp.chord.clipId === targetClipId) {
                        commitPendingChord(pendingStamp);
                    }
                }
            } else if (pendingStamp) {
                // Click without drag — stamp a note at the click location.
                if (
                    !insertFrozen(
                        targetClipId,
                        pendingStamp.beat,
                        pendingStamp.pitch,
                        gridSnap,
                        getDefaultNoteVelocity()
                    )
                ) {
                    const note = addMidiNote(
                        targetClipId,
                        pendingStamp.pitch,
                        pendingStamp.beat,
                        gridSnap,
                        getDefaultNoteVelocity()
                    );
                    pushUndoEntry(
                        'Draw MIDI note',
                        () => removeMidiNote(targetClipId, note.id),
                        () => appendNotesToClip(targetClipId, [note])
                    );
                }
                stampedByClickRef.current = pendingStamp;
                setSelectedNoteIds(new Set());
            } else if (!event.shiftKey) {
                // Alt-drag (explicit select) with no movement clears selection, matching
                // the previous alt-branch behaviour.
                setSelectedNoteIds(new Set());
            }

            rubberBandRef.current = null;
            pendingStampRef.current = null;
            dragRef.current = { ...INITIAL_DRAG_STATE };
            draw();
            return;
        }

        if (drag.mode === 'draw') {
            const dp = drawPreviewRef.current;
            if (dp) {
                if (!insertFrozen(targetClipId, dp.beat, dp.pitch, dp.duration, getDefaultNoteVelocity())) {
                    const note = addMidiNote(targetClipId, dp.pitch, dp.beat, dp.duration, getDefaultNoteVelocity());
                    pushUndoEntry(
                        'Draw MIDI note',
                        () => removeMidiNote(targetClipId, note.id),
                        () => appendNotesToClip(targetClipId, [note])
                    );
                }
            }
            drawPreviewRef.current = null;
            draw();
        } else if (drag.mode !== 'none' && drag.noteId) {
            // A9: use the clip that owns the dragged note (may be different from primary clipId)
            const noteClipId = drag.ownerClipId ?? clipId;
            const { noteId, origBeat, origDuration, mode } = drag;
            const preview = dragPreviewRef.current;

            if (mode === 'duplicate' && preview && (preview.beatDelta !== 0 || preview.pitchDelta !== 0)) {
                // Alt+drag duplicate: originals stay, copies land at final positions (R-A1)
                const dupIds = [...preview.noteIds];
                // A9: map each note to its owning clip
                const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(notes, clipId, openedClipNotes);
                // Group source notes by their owning clip
                const byClip = new Map<string, MidiNote[]>();
                const duplicatedRows = new Set<string>();
                for (const id of dupIds) {
                    const node = allNotesMap.get(id);
                    if (!node) {
                        continue;
                    }
                    const cid = noteToClip.get(id) ?? noteClipId;
                    const original =
                        projectionForViewId(id)?.ownersByViewId.get(id)?.row ?? baseGapOwnerForViewId(id)?.row;
                    const key = JSON.stringify([cid, original?.id ?? id]);
                    if (duplicatedRows.has(key)) {
                        continue;
                    }
                    duplicatedRows.add(key);
                    if (
                        insertFrozen(
                            cid,
                            Math.max(0, node.startBeat + preview.beatDelta),
                            clampMidiData7(node.pitch + preview.pitchDelta),
                            node.duration,
                            node.velocity,
                            node
                        )
                    ) {
                        continue;
                    }
                    const arr = byClip.get(cid) ?? [];
                    arr.push(node);
                    byClip.set(cid, arr);
                }
                const allCopyIds: string[] = [];
                const copyByClip: Array<{ clipId: string; notes: ReturnType<typeof snapshotClipNotes> }> = [];
                for (const [cid, srcNotes] of byClip) {
                    const copies = batchAddMidiNotes(
                        cid,
                        srcNotes.map((node) => ({
                            ...node,
                            id: undefined,
                            pitch: clampMidiData7(node.pitch + preview.pitchDelta),
                            startBeat: Math.max(0, node.startBeat + preview.beatDelta),
                        }))
                    );
                    allCopyIds.push(...copies.map((context) => context.id));
                    copyByClip.push({ clipId: cid, notes: copies });
                }
                if (copyByClip.length > 0) {
                    pushUndoEntry(
                        `Duplicate ${allCopyIds.length} note${allCopyIds.length > 1 ? 's' : ''}`,
                        () => {
                            for (const entry of copyByClip) {
                                removeNotesByIds(
                                    entry.clipId,
                                    entry.notes.map((node) => node.id)
                                );
                            }
                        },
                        () => {
                            for (const entry of copyByClip) {
                                appendNotesToClip(entry.clipId, entry.notes);
                            }
                        }
                    );
                }
                setSelectedNoteIds(new Set(allCopyIds));
            } else if (mode === 'move' && preview && (preview.beatDelta !== 0 || preview.pitchDelta !== 0)) {
                const movedIds = [...preview.noteIds];
                // A9: map each note to its owning clip for multi-clip moves
                const { noteToClip: noteToClip2, allNotesMap: allNotesMap2 } = buildNoteOwnershipMaps(
                    notes,
                    clipId,
                    openedClipNotes
                );
                const origPositions = movedIds.map((id) => {
                    const node = allNotesMap2.get(id);
                    const baseOwner = baseGapOwnerForViewId(id);
                    return {
                        viewId: id,
                        id: baseOwner?.row.id ?? id,
                        clipId: noteToClip2.get(id) ?? noteClipId,
                        beat: baseOwner?.row.startBeat ?? node?.startBeat ?? 0,
                        displayBeat: node?.startBeat ?? 0,
                        pitch: node?.pitch ?? 0,
                    };
                });
                const newPositions = origPositions.map((param) => ({
                    viewId: param.viewId,
                    id: param.id,
                    clipId: param.clipId,
                    beat: Math.max(0, param.beat + preview.beatDelta),
                    displayBeat: Math.max(0, param.displayBeat + preview.beatDelta),
                    // R-A12: snap final pitch to scale when constrain is active
                    pitch: snapToScalePitch(clampMidiData7(param.pitch + preview.pitchDelta)),
                }));
                if (newPositions.some((param) => projectionForViewId(param.viewId))) {
                    const positions = newPositions.map((param) => ({
                        ...param,
                        owner: projectionForViewId(param.viewId)?.ownersByViewId.get(param.viewId),
                        row: baseGapOwnerForViewId(param.viewId)?.row ?? allNotesMap2.get(param.viewId),
                    }));
                    void movePianoRollTakeRows(positions).catch((error) =>
                        logger.warn('Could not move selected MIDI take rows', error)
                    );
                } else {
                    const editedBaseRows = new Set<string>();
                    const basePositions: typeof newPositions = [];
                    for (const param of newPositions) {
                        const key = JSON.stringify([param.clipId, param.id]);
                        if (editedBaseRows.has(key)) {
                            continue;
                        }
                        editedBaseRows.add(key);
                        moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
                        basePositions.push(param);
                    }
                    if (basePositions.length > 0) {
                        pushUndoEntry(
                            `Move ${basePositions.length} note${basePositions.length > 1 ? 's' : ''}`,
                            () => {
                                for (const param of origPositions.filter((original) =>
                                    basePositions.some((base) => base.id === original.id)
                                )) {
                                    moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
                                }
                            },
                            () => {
                                for (const param of basePositions) {
                                    moveMidiNote(param.clipId, param.id, param.pitch, param.beat);
                                }
                            }
                        );
                    }
                }
            } else if (mode === 'resize-left' && preview?.beatOverride?.has(noteId)) {
                const override = preview.beatOverride.get(noteId)!;
                const note =
                    notes.find((node) => node.id === noteId) ??
                    openedClipNotes?.[noteClipId]?.find((node) => node.id === noteId);
                if (note && (override.beat !== origBeat || override.duration !== origDuration)) {
                    if (!editFrozen(noteId, { startBeat: override.beat, duration: override.duration })) {
                        const baseOwner = baseGapOwnerForViewId(noteId);
                        const storedId = baseOwner?.row.id ?? noteId;
                        const startBeat = baseOwner
                            ? baseOwner.row.startBeat + override.beat - baseOwner.displayedStartBeat
                            : override.beat;
                        const duration = baseOwner
                            ? baseOwner.row.duration + override.duration - baseOwner.displayedDuration
                            : override.duration;
                        const snapshotBefore = snapshotClipNotes(noteClipId);
                        resizeMidiNote(noteClipId, storedId, startBeat, duration);
                        const snapshotAfter = snapshotClipNotes(noteClipId);
                        pushEditedNoteUndo('Resize MIDI note', noteClipId, snapshotBefore, snapshotAfter, [storedId]);
                    }
                }
            } else if (mode === 'resize-right' && preview?.durationOverride?.has(noteId)) {
                const newDuration = preview.durationOverride.get(noteId)!;
                const note =
                    notes.find((node) => node.id === noteId) ??
                    openedClipNotes?.[noteClipId]?.find((node) => node.id === noteId);
                if (note && newDuration !== origDuration) {
                    if (!editFrozen(noteId, { duration: newDuration })) {
                        const baseOwner = baseGapOwnerForViewId(noteId);
                        const storedId = baseOwner?.row.id ?? noteId;
                        const duration = baseOwner
                            ? baseOwner.row.duration + newDuration - baseOwner.displayedDuration
                            : newDuration;
                        const snapshotBefore = snapshotClipNotes(noteClipId);
                        resizeMidiNote(noteClipId, storedId, undefined, duration);
                        const snapshotAfter = snapshotClipNotes(noteClipId);
                        pushEditedNoteUndo('Resize MIDI note', noteClipId, snapshotBefore, snapshotAfter, [storedId]);
                    }
                }
            }
        }
        dragPreviewRef.current = null;
        drawPreviewRef.current = null;

        const path = lassoPathRef.current;
        if (cancelLasso()) {
            if (!path || path.length < 3) {
                return;
            }
            // Lasso hit test against the note's bounding box (not just its
            // center — long notes with their center outside a tight lasso but
            // edges enclosed would otherwise be missed):
            //   1. Fast-reject via polygon AABB overlap.
            //   2. Select if any of the note's corners or center is inside the
            //      polygon (covers the common "polygon encloses note" case).
            //   3. Otherwise select if any polygon vertex falls inside the note
            //      rect (covers "small lasso drawn on top of a big note").
            // A full edge-intersection test is not needed for lasso UX and is
            // expensive for long polygons.
            const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);

            let pathMinX = Infinity;
            let pathMinY = Infinity;
            let pathMaxX = -Infinity;
            let pathMaxY = -Infinity;
            for (const point of path) {
                if (point.x < pathMinX) {
                    pathMinX = point.x;
                }
                if (point.y < pathMinY) {
                    pathMinY = point.y;
                }
                if (point.x > pathMaxX) {
                    pathMaxX = point.x;
                }
                if (point.y > pathMaxY) {
                    pathMaxY = point.y;
                }
            }

            const pointInPolygon = (px: number, py: number): boolean => {
                let inside = false;
                for (let index = 0, jIndex = path.length - 1; index < path.length; jIndex = index++) {
                    const pi = path[index]!;
                    const pj = path[jIndex]!;
                    if (pi.y > py !== pj.y > py && px < ((pj.x - pi.x) * (py - pi.y)) / (pj.y - pi.y) + pi.x) {
                        inside = !inside;
                    }
                }
                return inside;
            };

            const enclosed = new Set<string>();
            const testLasso = (noteList: MidiNote[]): void => {
                for (const note of noteList) {
                    const row = visiblePitches.indexOf(note.pitch);
                    if (row === -1) {
                        continue;
                    }
                    const nx = note.startBeat * beatWidth;
                    const ny = row * rowHeight;
                    const nw = note.duration * beatWidth;
                    const nxMax = nx + nw;
                    const nyMax = ny + rowHeight;

                    if (nxMax < pathMinX || nx > pathMaxX || nyMax < pathMinY || ny > pathMaxY) {
                        continue;
                    }

                    const samples: Array<[number, number]> = [
                        [nx, ny],
                        [nxMax, ny],
                        [nx, nyMax],
                        [nxMax, nyMax],
                        [nx + nw / 2, ny + rowHeight / 2],
                    ];
                    let hit = samples.some(([px, py]) => pointInPolygon(px, py));
                    if (!hit) {
                        for (const point of path) {
                            if (point.x >= nx && point.x <= nxMax && point.y >= ny && point.y <= nyMax) {
                                hit = true;
                                break;
                            }
                        }
                    }

                    if (hit) {
                        enclosed.add(note.id);
                    }
                }
            };
            testLasso(notes);
            if (openedClipNotes) {
                for (const [oid, openedNotes] of Object.entries(openedClipNotes)) {
                    if (oid === clipId) {
                        continue;
                    }
                    testLasso(openedNotes);
                }
            }
            setSelectedNoteIds(enclosed);
            return;
        }

        if (drag.mode === 'paint') {
            const paintedIds = [...paintNotesRef.current];
            if (paintedIds.length > 0) {
                // The painted notes live in the target clip, so the undo
                // snapshot must be read from — and retracted in — that clip.
                const paintedNotes = targetClipNotes
                    .filter((node) => paintNotesRef.current.has(node.id))
                    .map((node) => ({ ...node }));
                pushUndoEntry(
                    `Paint ${paintedIds.length} note${paintedIds.length > 1 ? 's' : ''}`,
                    () => {
                        for (const id of paintedIds) {
                            removeMidiNote(targetClipId, id);
                        }
                    },
                    () => {
                        appendNotesToClip(targetClipId, paintedNotes);
                    }
                );
            }
            paintNotesRef.current = new Set();
        }

        dragRef.current = { ...INITIAL_DRAG_STATE };
    };

    const handleMouseLeave = (event: MouseEvent<HTMLCanvasElement>): void => {
        if (!cancelLasso()) {
            handleMouseUp(event);
        }
    };

    const handleDoubleClick = (event: MouseEvent<HTMLCanvasElement>): void => {
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        const x = contentX(event.clientX, rect);
        const rawY = event.clientY - rect.top;
        if (rawY < RULER_HEIGHT) {
            return;
        }
        const hit = hitTest(x, rawY - getPianoRollRowTop(0));
        if (hit) {
            const stamped = stampedByClickRef.current;
            stampedByClickRef.current = null;
            if ((stamped && isStampedCell(hit.note, stamped)) || refuseNoteEditOnFrozenTrack([hit.ownerClipId])) {
                return;
            }
            if (editFrozen(hit.note.id, null)) {
                return;
            }
            const ownerClipId = hit.ownerClipId;
            const notesBefore = snapshotClipNotes(ownerClipId);
            const storedId = storedNoteId(hit.note.id);
            removeMidiNote(ownerClipId, storedId);
            const notesAfter = snapshotClipNotes(ownerClipId);
            pushMembershipUndo('Delete MIDI note', [{ clipId: ownerClipId, before: notesBefore, after: notesAfter }]);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLCanvasElement>): void => {
        if (event.key === 'Escape' && cancelLasso()) {
            event.preventDefault();
            return;
        }
        const keyContext = { selectedNoteIds, stepInput, owners, isTakeView: projectionForViewId };
        if (refuseNoteEditOnFrozenTrack(keyClips(event, keyContext))) {
            event.preventDefault();
            event.nativeEvent.stopImmediatePropagation();
            return;
        }
        // The focused piano roll owns Delete / Backspace even with nothing
        // selected: claiming the key (preventDefault) keeps the global layer
        // from deleting arrangement clips behind the editor. Every key this
        // handler consumes is claimed the same way; keys it leaves alone
        // (undo, Space, save, ...) stay with the global shortcut layer.
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.preventDefault();
        }
        if ((event.key === 'Delete' || event.key === 'Backspace') && selectedNoteIds.size > 0) {
            // A9: group selected notes by owning clip for multi-clip delete
            const notesWithClip: Array<{ note: MidiNote; ownerClipId: string }> = [];
            for (const node of notes) {
                if (selectedNoteIds.has(node.id)) {
                    notesWithClip.push({ note: { ...node }, ownerClipId: clipId });
                }
            }
            if (openedClipNotes) {
                for (const [oid, ns] of Object.entries(openedClipNotes)) {
                    if (oid === clipId) {
                        continue;
                    }
                    for (const node of ns) {
                        if (selectedNoteIds.has(node.id)) {
                            notesWithClip.push({ note: { ...node }, ownerClipId: oid });
                        }
                    }
                }
            }
            // Undo must restore the exact prior notes — original ids and every
            // expression field — so each affected clip is snapshotted whole
            // before and after the removal instead of reconstructing notes.
            const editedOriginalRows = new Set<string>();
            const baseNotesWithClip = notesWithClip.filter(({ note }) => {
                const owner = projectionForViewId(note.id)?.ownersByViewId.get(note.id);
                if (!owner) {
                    return true;
                }
                const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
                if (!editedOriginalRows.has(key)) {
                    editedOriginalRows.add(key);
                    editFrozen(note.id, null);
                }
                return false;
            });
            const uniqueBaseNotes = baseNotesWithClip.filter(
                ({ note, ownerClipId }, index) =>
                    baseNotesWithClip.findIndex(
                        (entry) =>
                            entry.ownerClipId === ownerClipId && storedNoteId(entry.note.id) === storedNoteId(note.id)
                    ) === index
            );
            const affectedClips = [...new Set(uniqueBaseNotes.map((entry) => entry.ownerClipId))];
            const clipSnapshots = affectedClips.map((oid) => ({ clipId: oid, before: snapshotClipNotes(oid) }));
            for (const { note, ownerClipId: oid } of uniqueBaseNotes) {
                removeMidiNote(oid, storedNoteId(note.id));
            }
            if (uniqueBaseNotes.length > 0) {
                const snapshotsAfter = clipSnapshots.map((entry) => ({
                    clipId: entry.clipId,
                    after: snapshotClipNotes(entry.clipId),
                }));
                pushMembershipUndo(
                    `Delete ${uniqueBaseNotes.length} note${uniqueBaseNotes.length > 1 ? 's' : ''}`,
                    clipSnapshots.map((entry) => ({
                        ...entry,
                        after: snapshotsAfter.find((after) => after.clipId === entry.clipId)!.after,
                    }))
                );
            }
            setSelectedNoteIds(new Set());
        }
        if (event.key === 'a' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            const allIds = new Set(notes.map((node) => node.id));
            if (openedClipNotes) {
                for (const [oid, openedNotes] of Object.entries(openedClipNotes)) {
                    if (oid === clipId) {
                        continue;
                    }
                    for (const node of openedNotes) {
                        allIds.add(node.id);
                    }
                }
            }
            setSelectedNoteIds(allIds);
        }

        // ── A2: Ctrl/Cmd+D — Duplicate selection forward ───────────────────
        if (event.key === 'd' && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
            event.preventDefault();
            // Prevent global arrangement.duplicateClip shortcut from also firing
            event.nativeEvent.stopImmediatePropagation();
            // A9: build targets from both primary and opened clips
            const targetsWithClip: Array<{ note: MidiNote; ownerClipId: string }> = [];
            if (selectedNoteIds.size > 0) {
                for (const node of notes) {
                    if (selectedNoteIds.has(node.id)) {
                        targetsWithClip.push({ note: node, ownerClipId: clipId });
                    }
                }
                if (openedClipNotes) {
                    for (const [oid, openedNotes] of Object.entries(openedClipNotes)) {
                        if (oid === clipId) {
                            continue;
                        }
                        for (const node of openedNotes) {
                            if (selectedNoteIds.has(node.id)) {
                                targetsWithClip.push({ note: node, ownerClipId: oid });
                            }
                        }
                    }
                }
            } else {
                for (const node of notes) {
                    targetsWithClip.push({ note: node, ownerClipId: clipId });
                }
            }
            if (targetsWithClip.length > 0) {
                const allTargetNotes = targetsWithClip.map((time) => time.note);
                const selStart = Math.min(...allTargetNotes.map((node) => node.startBeat));
                const selEnd = Math.max(...allTargetNotes.map((node) => node.startBeat + node.duration));
                const span = selEnd - selStart;
                // Group by clip
                const byClip = new Map<string, MidiNote[]>();
                const duplicatedRows = new Set<string>();
                for (const { note, ownerClipId: oid } of targetsWithClip) {
                    const original =
                        projectionForViewId(note.id)?.ownersByViewId.get(note.id)?.row ??
                        baseGapOwnerForViewId(note.id)?.row;
                    const key = JSON.stringify([oid, original?.id ?? note.id]);
                    if (duplicatedRows.has(key)) {
                        continue;
                    }
                    duplicatedRows.add(key);
                    if (insertFrozen(oid, note.startBeat + span, note.pitch, note.duration, note.velocity, note)) {
                        continue;
                    }
                    const arr = byClip.get(oid) ?? [];
                    arr.push(note);
                    byClip.set(oid, arr);
                }
                const allCopyIds: string[] = [];
                const copyByClip: Array<{ clipId: string; notes: ReturnType<typeof snapshotClipNotes> }> = [];
                for (const [cid, clipNotes] of byClip) {
                    const copies = batchAddMidiNotes(
                        cid,
                        clipNotes.map((node) => ({
                            ...node,
                            id: undefined,
                            startBeat: node.startBeat + span,
                        }))
                    );
                    allCopyIds.push(...copies.map((context) => context.id));
                    copyByClip.push({ clipId: cid, notes: copies });
                }
                if (copyByClip.length > 0) {
                    pushUndoEntry(
                        `Duplicate ${allCopyIds.length} note${allCopyIds.length > 1 ? 's' : ''} forward`,
                        () => {
                            for (const entry of copyByClip) {
                                removeNotesByIds(
                                    entry.clipId,
                                    entry.notes.map((node) => node.id)
                                );
                            }
                        },
                        () => {
                            for (const entry of copyByClip) {
                                appendNotesToClip(entry.clipId, entry.notes);
                            }
                        }
                    );
                }
                setSelectedNoteIds(new Set(allCopyIds));
            }
        }

        // A9: helper — determine the single owning clip for all selected notes, or null if they span multiple clips
        const getSingleClipForSelection = (): string | null => {
            if ([...selectedNoteIds].some((id) => projectionForViewId(id))) {
                return null;
            }
            const primaryHasSelected = notes.some((node) => selectedNoteIds.has(node.id));
            let ownerClip: string | null = primaryHasSelected ? clipId : null;
            if (openedClipNotes) {
                for (const [oid, openedNotes] of Object.entries(openedClipNotes)) {
                    if (oid === clipId) {
                        continue;
                    }
                    const hasSelected = openedNotes.some((node) => selectedNoteIds.has(node.id));
                    if (hasSelected) {
                        if (ownerClip !== null && ownerClip !== oid) {
                            return null;
                        } // spans multiple clips
                        ownerClip = oid;
                    }
                }
            }
            return ownerClip;
        };

        // ── A4: L — Legato ─────────────────────────────────────────────────
        if (
            event.key === 'l' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !stepInput &&
            selectedNoteIds.size > 0
        ) {
            const singleClip = getSingleClipForSelection();
            if (singleClip !== null) {
                event.preventDefault();
                const ids = [...new Set(Array.from(selectedNoteIds, storedNoteId))];
                const snapshotBefore = snapshotClipNotes(singleClip);
                legatoNotes(singleClip, ids);
                const snapshotAfter = snapshotClipNotes(singleClip);
                pushEditedNoteUndo('Legato notes', singleClip, snapshotBefore, snapshotAfter, ids);
            }
        }

        // ── A5: Shift+S — Split at cursor ──────────────────────────────────
        if (event.key === 'S' && event.shiftKey && !event.metaKey && !event.ctrlKey && selectedNoteIds.size > 0) {
            const singleClip = getSingleClipForSelection();
            if (singleClip !== null) {
                // The transport playhead is an arrangement beat; the transform
                // wants the clip-relative beat under it. A playhead outside the
                // clip's visible span splits nothing.
                const splitBeat = readClipPlayheadBeat(singleClip);
                if (splitBeat !== undefined) {
                    event.preventDefault();
                    event.stopPropagation();
                    const ids = [...new Set(Array.from(selectedNoteIds, storedNoteId))];
                    const snapshotBefore = snapshotClipNotes(singleClip);
                    splitNoteAtBeat(singleClip, ids, splitBeat);
                    const snapshotAfter = snapshotClipNotes(singleClip);
                    pushMembershipUndo('Split notes at cursor', [
                        { clipId: singleClip, before: snapshotBefore, after: snapshotAfter },
                    ]);
                    setSelectedNoteIds(new Set());
                }
            }
        }

        // ── A6: J — Join adjacent same-pitch notes ─────────────────────────
        if (
            event.key === 'j' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !stepInput &&
            selectedNoteIds.size >= 2
        ) {
            const singleClip = getSingleClipForSelection();
            if (singleClip !== null) {
                event.preventDefault();
                const ids = [...new Set(Array.from(selectedNoteIds, storedNoteId))];
                const snapshotBefore = snapshotClipNotes(singleClip);
                joinNotes(singleClip, ids);
                const snapshotAfter = snapshotClipNotes(singleClip);
                pushMembershipUndo('Join notes', [
                    { clipId: singleClip, before: snapshotBefore, after: snapshotAfter },
                ]);
                setSelectedNoteIds(new Set());
            }
        }

        if (!stepInput && selectedNoteIds.size > 0) {
            // A9: build selected notes from both primary and opened clips, tracking owning clip
            const selectedWithClip: Array<{ note: MidiNote; ownerClipId: string }> = [];
            for (const node of notes) {
                if (selectedNoteIds.has(node.id)) {
                    selectedWithClip.push({ note: node, ownerClipId: clipId });
                }
            }
            if (openedClipNotes) {
                for (const [oid, ns] of Object.entries(openedClipNotes)) {
                    if (oid === clipId) {
                        continue;
                    }
                    for (const node of ns) {
                        if (selectedNoteIds.has(node.id)) {
                            selectedWithClip.push({ note: node, ownerClipId: oid });
                        }
                    }
                }
            }
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                const delta = event.key === 'ArrowRight' ? gridSnap : -gridSnap;
                const before = selectedWithClip.map(({ note: node, ownerClipId: oid }) => ({
                    viewId: node.id,
                    id: storedNoteId(node.id),
                    clipId: oid,
                    beat: baseGapOwnerForViewId(node.id)?.row.startBeat ?? node.startBeat,
                    displayBeat: node.startBeat,
                    pitch: node.pitch,
                }));
                const after = before.map((entry) => ({
                    ...entry,
                    beat: Math.max(0, entry.beat + delta),
                    displayBeat: Math.max(0, entry.displayBeat + delta),
                }));
                const editedOriginalRows = new Set<string>();
                const editedBaseRows = new Set<string>();
                const baseBefore: typeof before = [];
                const baseAfter: typeof after = [];
                for (const [index, next] of after.entries()) {
                    const owner = projectionForViewId(next.viewId)?.ownersByViewId.get(next.viewId);
                    if (owner) {
                        const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
                        if (!editedOriginalRows.has(key)) {
                            editedOriginalRows.add(key);
                            editFrozen(next.viewId, { startBeat: next.displayBeat });
                        }
                    } else {
                        const key = JSON.stringify([next.clipId, next.id]);
                        if (editedBaseRows.has(key)) {
                            continue;
                        }
                        editedBaseRows.add(key);
                        moveMidiNote(next.clipId, next.id, next.pitch, next.beat);
                        baseBefore.push(before[index]!);
                        baseAfter.push(next);
                    }
                }
                if (baseBefore.length > 0) {
                    pushUndoEntry(
                        `Nudge ${baseBefore.length} note${baseBefore.length > 1 ? 's' : ''}`,
                        () => {
                            for (const b of baseBefore) {
                                moveMidiNote(b.clipId, b.id, b.pitch, b.beat);
                            }
                        },
                        () => {
                            for (const alpha of baseAfter) {
                                moveMidiNote(alpha.clipId, alpha.id, alpha.pitch, alpha.beat);
                            }
                        }
                    );
                }
            }
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                const semis = event.shiftKey ? 12 : 1;
                const delta = event.key === 'ArrowUp' ? semis : -semis;
                const before = selectedWithClip.map(({ note: node, ownerClipId: oid }) => ({
                    viewId: node.id,
                    id: storedNoteId(node.id),
                    clipId: oid,
                    pitch: node.pitch,
                    beat: baseGapOwnerForViewId(node.id)?.row.startBeat ?? node.startBeat,
                }));
                const after = before.map((entry) => ({ ...entry, pitch: clampMidiData7(entry.pitch + delta) }));
                const editedOriginalRows = new Set<string>();
                const editedBaseRows = new Set<string>();
                const baseBefore: typeof before = [];
                const baseAfter: typeof after = [];
                for (const [index, next] of after.entries()) {
                    const owner = projectionForViewId(next.viewId)?.ownersByViewId.get(next.viewId);
                    if (owner) {
                        const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
                        if (!editedOriginalRows.has(key)) {
                            editedOriginalRows.add(key);
                            editFrozen(next.viewId, { pitch: next.pitch });
                        }
                    } else {
                        const key = JSON.stringify([next.clipId, next.id]);
                        if (editedBaseRows.has(key)) {
                            continue;
                        }
                        editedBaseRows.add(key);
                        moveMidiNote(next.clipId, next.id, next.pitch, next.beat);
                        baseBefore.push(before[index]!);
                        baseAfter.push(next);
                    }
                }
                if (baseBefore.length > 0) {
                    pushUndoEntry(
                        `Transpose ${delta > 0 ? '+' : ''}${delta} semitone${Math.abs(delta) !== 1 ? 's' : ''}`,
                        () => {
                            for (const b of baseBefore) {
                                moveMidiNote(b.clipId, b.id, b.pitch, b.beat);
                            }
                        },
                        () => {
                            for (const alpha of baseAfter) {
                                moveMidiNote(alpha.clipId, alpha.id, alpha.pitch, alpha.beat);
                            }
                        }
                    );
                }
            }
        }

        if (stepInput) {
            if (event.key === 'Enter' || (event.key === ' ' && event.ctrlKey)) {
                event.preventDefault();
            }
            if (event.key === 'ArrowRight') {
                event.preventDefault();
                stepRecordAdvance();
            } else if (event.key === 'ArrowLeft') {
                event.preventDefault();
                stepRecordRetreat();
            } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                stepRecordStepUp();
            } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                stepRecordStepDown();
            } else if (event.key === ' ' && event.ctrlKey) {
                const state = stepRecordStore.value;
                if (state) {
                    stepRecordNoteOn(state.currentPitch);
                    stepRecordNoteOff(state.currentPitch);
                }
            } else if (event.key === 'Enter') {
                stepRecordAdvance();
            } else if (event.key === 'Backspace') {
                stepRecordRetreat();
            }

            const velocityPresets: Record<string, number> = {
                '1': 18,
                '2': 36,
                '3': 54,
                '4': 72,
                '5': 90,
                '6': 108,
                '7': 127,
            };
            const preset = velocityPresets[event.key];
            if (preset !== undefined) {
                event.preventDefault();
                const { noteToClip, allNotesMap } = buildNoteOwnershipMaps(notes, clipId, openedClipNotes);
                const selectedNotesWithClip: Array<{ viewId: string; id: string; clipId: string; velocity: number }> =
                    [];
                for (const id of selectedNoteIds) {
                    const note = allNotesMap.get(id);
                    const ownerClip = noteToClip.get(id);
                    if (note && ownerClip) {
                        selectedNotesWithClip.push({
                            viewId: id,
                            id: storedNoteId(id),
                            clipId: ownerClip,
                            velocity: note.velocity,
                        });
                    }
                }
                const editedOriginalRows = new Set<string>();
                const editedBaseRows = new Set<string>();
                const baseNotesWithClip = selectedNotesWithClip.filter((item) => {
                    const owner = projectionForViewId(item.viewId)?.ownersByViewId.get(item.viewId);
                    if (!owner) {
                        const key = JSON.stringify([item.clipId, item.id]);
                        if (editedBaseRows.has(key)) {
                            return false;
                        }
                        editedBaseRows.add(key);
                        return true;
                    }
                    const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
                    if (!editedOriginalRows.has(key)) {
                        editedOriginalRows.add(key);
                        editFrozen(item.viewId, { velocity: preset });
                    }
                    return false;
                });
                for (const item of baseNotesWithClip) {
                    setNoteVelocity(item.clipId, item.id, preset);
                }
                if (baseNotesWithClip.length > 0) {
                    pushUndoEntry(
                        'Set velocity',
                        () => {
                            for (const output of baseNotesWithClip) {
                                setNoteVelocity(output.clipId, output.id, output.velocity);
                            }
                        },
                        () => {
                            for (const output of baseNotesWithClip) {
                                setNoteVelocity(output.clipId, output.id, preset);
                            }
                        }
                    );
                }
            }
        }
    };

    const handleContextMenu = (event: MouseEvent<HTMLCanvasElement>): void => {
        event.preventDefault();
        cancelLasso();
        abandonArmedPrimaryGesture();
        const canvas = canvasRef.current;
        if (!canvas) {
            return;
        }
        const rect = canvas.getBoundingClientRect();
        // Menu position is viewport space (it is a fixed overlay); the beat it
        // acts on is content space.
        setCtxMenu({ x: event.clientX, y: event.clientY, beat: contentX(event.clientX, rect) / beatWidth });
    };

    return {
        handleMouseDown,
        handleMouseMove,
        handleMouseUp,
        handleMouseLeave,
        cancelLasso,
        handleDoubleClick,
        handleKeyDown,
        handleContextMenu,
        ctxMenu,
        setCtxMenu,
        hoverCursor,
    };
}
