import { trackStore } from '#/modules/Arrangement/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { createAttachedCanvas } from '#/utils/UI/createAttachedCanvas';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { resolveClipSongGridOriginForTracks } from '../../helpers/audibleNoteWindow';
import { drawPianoRollLasso } from '../../helpers/drawPianoRollLasso';
import { getDefaultNoteVelocity } from '../../helpers/getDefaultNoteVelocity';
import {
    PITCH_RAIL_WIDTH,
    type PianoRollLassoPath,
    getPianoRollContentHeight,
    getPianoRollRowTop,
    getScaleIntervals,
    getVisiblePitches,
} from '../../helpers/pianoRollConstants';
import { isShadedRow } from '../../helpers/pianoRollPitchKind';
import { type PianoRollPointed, type PianoRollPointedSignal } from '../../helpers/pianoRollPointedSignal';

import { drawBackground, drawNoteGrid, resolveRowColors } from './gridRenderer';
import { drawActiveNotes, drawGhostNotes, drawNotePreview, drawOpenedClipNotes } from './noteRenderer';
import { drawRubberBand, drawSilentRegions, drawStepCursor } from './overlayRenderer';
import {
    type PianoRollClipWindow,
    type PianoRollRenderTrack,
    type ViewportRange,
    buildPitchToRow,
    resolvePrimaryClipWindow,
} from './pianoRollGeometry';
import { paintRuler } from './rulerRenderer';

/**
 * Extra grid cached either side of the viewport, as a fraction of the viewport
 * width. The cache is rebuilt only when scrolling leaves the cached window, so
 * this trades backing-store memory for grid re-strokes: at 0.5 the cache is
 * two viewports wide and a rebuild happens once per half-viewport of travel
 * instead of once per frame.
 */
const GRID_CACHE_MARGIN_RATIO = 0.5;

export type PianoRollRef<Value> = { current: Value };

export type PianoRollRendererDeps = {
    canvasRef: PianoRollRef<HTMLCanvasElement | null>;
    /** The ruler's own canvas, which stays at the top of the view while the rows scroll. */
    rulerRef: PianoRollRef<HTMLCanvasElement | null>;
    pointed: Pick<PianoRollPointedSignal, 'get'>;
    /**
     * The `overflow-auto` scroll container that owns the piano roll's scroll
     * position. Its `scrollLeft` is the drawing origin and its `clientWidth`
     * (minus `PITCH_RAIL_WIDTH`) is the width the backing store is sized to.
     * Read live inside the rAF loop rather than mirrored through React state,
     * so the drawn offset can never lag the browser's own scroll by a frame.
     */
    scrollRef: PianoRollRef<HTMLElement | null>;
    notes: MidiNote[];
    openedClipNotes?: Record<string, MidiNote[]>;
    clipId: string;
    trackId: string;
    beatWidth: number;
    rowHeight: number;
    gridSnap: number;
    scaleType: string;
    scaleRoot: number;
    isFolded: boolean;
    selectedNoteIds: Set<string>;
    stepInput: boolean;
    stepBeat: number;
    stepPitch: number;
    showGhostNotes: boolean;
    /** A9: additional clip IDs open simultaneously in the piano roll */
    openedClipIds?: string[];
    /** Current draw preview (drag-to-create) */
    drawPreviewRef: PianoRollRef<{ beat: number; pitch: number; duration: number } | null>;
    /** Active rubber band selection rectangle */
    rubberBandRef: PianoRollRef<{ x: number; y: number; w: number; h: number } | null>;
    lassoPathRef: PianoRollRef<PianoRollLassoPath | null>;
    /** Ephemeral drag preview — avoids flooding midiStore during note move/resize */
    dragPreviewRef: PianoRollRef<{
        noteIds: Set<string>;
        beatDelta: number;
        pitchDelta: number;
        durationOverride?: Map<string, number>;
        beatOverride?: Map<string, { beat: number; duration: number }>;
    } | null>;
};

export type PianoRollRendererMirrorRefs = {
    notesRef: PianoRollRef<MidiNote[]>;
    openedClipNotesRef: PianoRollRef<Record<string, MidiNote[]> | undefined>;
    beatWidthRef: PianoRollRef<number>;
    rowHeightRef: PianoRollRef<number>;
    gridSnapRef: PianoRollRef<number>;
    scaleTypeRef: PianoRollRef<string>;
    scaleRootRef: PianoRollRef<number>;
    isFoldedRef: PianoRollRef<boolean>;
    selectedNoteIdsRef: PianoRollRef<Set<string>>;
    stepInputRef: PianoRollRef<boolean>;
    stepBeatRef: PianoRollRef<number>;
    stepPitchRef: PianoRollRef<number>;
    showGhostNotesRef: PianoRollRef<boolean>;
    clipIdRef: PianoRollRef<string>;
    trackIdRef: PianoRollRef<string>;
    openedClipIdsRef: PianoRollRef<string[]>;
    themeRevisionRef: PianoRollRef<number>;
};

export type PianoRollRendererCacheRefs = {
    gridCacheRef: PianoRollRef<HTMLCanvasElement | null>;
    gridCacheKeyRef: PianoRollRef<string>;
    gridWindowStartRef: PianoRollRef<number>;
};

export type PianoRollRendererSentinels = {
    prevNotesRef: PianoRollRef<MidiNote[] | null>;
    prevOpenedNotesRef: PianoRollRef<Record<string, MidiNote[]> | undefined>;
    prevMidiStateRef: PianoRollRef<object | null>;
    prevTracksRef: PianoRollRef<object | null>;
    prevSelIdsRef: PianoRollRef<Set<string> | null>;
    prevDragRef: PianoRollRef<unknown>;
    prevDrawPreviewRef: PianoRollRef<unknown>;
    prevRubberRef: PianoRollRef<unknown>;
    prevLassoPathRef: PianoRollRef<PianoRollLassoPath | null>;
    prevLassoLengthRef: PianoRollRef<number>;
    prevGhostRef: PianoRollRef<boolean | null>;
    prevScrollRef: PianoRollRef<number | null>;
    prevPointedRef: PianoRollRef<PianoRollPointed | null>;
    /** The scroll offset the ruler was last painted at. */
    rulerScrollRef: PianoRollRef<number | null>;
};

export type PianoRollFrameState = {
    mirror: PianoRollRendererMirrorRefs;
    cache: PianoRollRendererCacheRefs;
    sentinels: PianoRollRendererSentinels;
};

type MirroredProps = {
    beatWidth: number;
    rowHeight: number;
    gridSnap: number;
    scaleType: string;
    scaleRoot: number;
    isFolded: boolean;
    selectedNoteIds: Set<string>;
    stepInput: boolean;
    stepBeat: number;
    stepPitch: number;
    showGhostNotes: boolean;
    clipId: string;
    trackId: string;
    themeRevision: number;
};

function readMirroredProps(mirror: PianoRollRendererMirrorRefs): MirroredProps {
    return {
        beatWidth: mirror.beatWidthRef.current,
        rowHeight: mirror.rowHeightRef.current,
        gridSnap: mirror.gridSnapRef.current,
        scaleType: mirror.scaleTypeRef.current,
        scaleRoot: mirror.scaleRootRef.current,
        isFolded: mirror.isFoldedRef.current,
        selectedNoteIds: mirror.selectedNoteIdsRef.current,
        stepInput: mirror.stepInputRef.current,
        stepBeat: mirror.stepBeatRef.current,
        stepPitch: mirror.stepPitchRef.current,
        showGhostNotes: mirror.showGhostNotesRef.current,
        clipId: mirror.clipIdRef.current,
        trackId: mirror.trackIdRef.current,
        themeRevision: mirror.themeRevisionRef.current,
    };
}

type PitchGrid = {
    visiblePitches: number[];
    pitchToRow: Map<number, number>;
    noteAreaHeight: number;
    height: number;
};

function buildPitchGrid(scaleType: string, scaleRoot: number, isFolded: boolean, rowHeight: number): PitchGrid {
    const visiblePitches = getVisiblePitches(scaleType, scaleRoot, isFolded);
    const pitchToRow = buildPitchToRow(visiblePitches);
    return {
        visiblePitches,
        pitchToRow,
        noteAreaHeight: visiblePitches.length * rowHeight,
        height: getPianoRollContentHeight(visiblePitches.length, rowHeight),
    };
}

type FrameSnapshot = PitchGrid & {
    props: MirroredProps;
    midiState: typeof midiStore.value;
    trackState: typeof trackStore.value;
    notes: MidiNote[];
    openedNotes: Record<string, MidiNote[]> | undefined;
    tracks: readonly PianoRollRenderTrack[] | null;
    openedIds: string[];
    audibleWindow: PianoRollClipWindow | undefined;
    originBeat: number;
    gridOriginBeat: number;
    dpr: number;
    viewportWidth: number;
    targetW: number;
    targetH: number;
    scrollDevicePx: number;
    scrollPx: number;
    view: ViewportRange;
};

function resolveFrameOriginBeat(audibleWindow: PianoRollClipWindow | undefined): number {
    if (audibleWindow !== undefined && Number.isFinite(audibleWindow.startBeat)) {
        return Math.min(0, audibleWindow.startBeat) || 0;
    }
    return 0;
}

function buildFrameSnapshot(state: PianoRollFrameState, deps: PianoRollRendererDeps): FrameSnapshot | null {
    const props = readMirroredProps(state.mirror);
    const midiState = midiStore.value;
    const trackState = trackStore.value;
    const notes = state.mirror.notesRef.current;
    const openedNotes = state.mirror.openedClipNotesRef.current;
    const tracks = trackState?.tracks ?? null;
    const openedIds = state.mirror.openedClipIdsRef.current;
    const audibleWindow = resolvePrimaryClipWindow(tracks, props.clipId);
    const originBeat = resolveFrameOriginBeat(audibleWindow);
    const gridOriginBeat = resolveClipSongGridOriginForTracks(props.clipId, tracks ?? []);
    const dpr = window.devicePixelRatio || 1;
    const grid = buildPitchGrid(props.scaleType, props.scaleRoot, props.isFolded, props.rowHeight);
    const scrollEl = deps.scrollRef.current;
    const viewportWidth = (scrollEl?.clientWidth ?? 0) - PITCH_RAIL_WIDTH;
    if (viewportWidth <= 0) {
        return null;
    }
    const targetW = Math.round(viewportWidth * dpr);
    const targetH = Math.round(grid.height * dpr);
    const scrollDevicePx = Math.max(0, Math.round((scrollEl?.scrollLeft ?? 0) * dpr));
    const scrollPx = scrollDevicePx / dpr;
    const view: ViewportRange = { leftPx: scrollPx, rightPx: scrollPx + viewportWidth };
    return {
        props,
        midiState,
        trackState,
        notes,
        openedNotes,
        tracks,
        openedIds,
        audibleWindow,
        originBeat,
        gridOriginBeat,
        dpr,
        visiblePitches: grid.visiblePitches,
        pitchToRow: grid.pitchToRow,
        noteAreaHeight: grid.noteAreaHeight,
        height: grid.height,
        viewportWidth,
        targetW,
        targetH,
        scrollDevicePx,
        scrollPx,
        view,
    };
}

function syncCanvasSize(canvas: HTMLCanvasElement, snapshot: FrameSnapshot): void {
    if (canvas.width !== snapshot.targetW || canvas.height !== snapshot.targetH) {
        canvas.width = snapshot.targetW;
        canvas.height = snapshot.targetH;
        canvas.style.width = `${snapshot.viewportWidth}px`;
    }
}

type GridDirtyState = {
    gridDirty: boolean;
    scrollDirty: boolean;
    windowStartDevicePx: number;
    cacheDeviceWidth: number;
    gridKey: string;
};

function resolveGridDirty(
    snapshot: FrameSnapshot,
    cache: PianoRollRendererCacheRefs,
    sentinels: PianoRollRendererSentinels
): GridDirtyState {
    const marginDevicePx = Math.round(snapshot.targetW * GRID_CACHE_MARGIN_RATIO);
    const cacheDeviceWidth = snapshot.targetW + marginDevicePx * 2;
    const gridKey = `${snapshot.props.rowHeight}|${snapshot.props.beatWidth}|${snapshot.props.gridSnap}|${snapshot.props.scaleType}|${snapshot.props.scaleRoot}|${snapshot.props.isFolded}|${snapshot.targetW}|${snapshot.targetH}|${snapshot.dpr}|${snapshot.props.themeRevision}|${snapshot.originBeat}|${snapshot.gridOriginBeat}`;
    const cachedWindowStart = cache.gridWindowStartRef.current;
    const gridDirty =
        gridKey !== cache.gridCacheKeyRef.current ||
        cachedWindowStart < 0 ||
        snapshot.scrollDevicePx < cachedWindowStart ||
        snapshot.scrollDevicePx + snapshot.targetW > cachedWindowStart + cacheDeviceWidth;
    let windowStartDevicePx = cachedWindowStart;
    if (gridDirty) {
        windowStartDevicePx = Math.max(0, snapshot.scrollDevicePx - marginDevicePx);
    }
    const scrollDirty = snapshot.scrollDevicePx !== sentinels.prevScrollRef.current;
    return { gridDirty, scrollDirty, windowStartDevicePx, cacheDeviceWidth, gridKey };
}

type FrameLasso = { path: PianoRollLassoPath | null; length: number };

function isNoteStateDirty(
    snapshot: FrameSnapshot,
    state: PianoRollFrameState,
    deps: PianoRollRendererDeps,
    lasso: FrameLasso
): boolean {
    const sentinels = state.sentinels;
    const notesDirty = snapshot.notes !== sentinels.prevNotesRef.current;
    const openedDirty = snapshot.openedNotes !== sentinels.prevOpenedNotesRef.current;
    const midiDirty = snapshot.midiState !== sentinels.prevMidiStateRef.current;
    const tracksDirty = snapshot.trackState !== sentinels.prevTracksRef.current;
    const selDirty = snapshot.props.selectedNoteIds !== sentinels.prevSelIdsRef.current;
    const dragDirty = deps.dragPreviewRef.current !== sentinels.prevDragRef.current;
    const drawDirty = deps.drawPreviewRef.current !== sentinels.prevDrawPreviewRef.current;
    const rubberDirty = deps.rubberBandRef.current !== sentinels.prevRubberRef.current;
    // Points append in place during a gesture. The reference changes at its boundaries.
    const lassoDirty =
        lasso.path !== sentinels.prevLassoPathRef.current || lasso.length !== sentinels.prevLassoLengthRef.current;
    return (
        notesDirty ||
        openedDirty ||
        midiDirty ||
        tracksDirty ||
        selDirty ||
        dragDirty ||
        drawDirty ||
        rubberDirty ||
        lassoDirty
    );
}

type FrameDirty = GridDirtyState & {
    lasso: FrameLasso;
    needsRepaint: boolean;
};

function resolveFrameDirty(
    snapshot: FrameSnapshot,
    state: PianoRollFrameState,
    deps: PianoRollRendererDeps
): FrameDirty {
    const grid = resolveGridDirty(snapshot, state.cache, state.sentinels);
    const lassoPath = deps.lassoPathRef.current;
    const lasso: FrameLasso = { path: lassoPath, length: lassoPath?.length ?? 0 };
    const noteStateDirty = isNoteStateDirty(snapshot, state, deps, lasso);
    const ghostDirty = snapshot.props.showGhostNotes !== state.sentinels.prevGhostRef.current;
    const pointedDirty = deps.pointed.get() !== state.sentinels.prevPointedRef.current;
    const needsRepaint = grid.gridDirty || grid.scrollDirty || noteStateDirty || ghostDirty || pointedDirty;
    return { ...grid, lasso, needsRepaint };
}

function rememberFrameState(
    snapshot: FrameSnapshot,
    state: PianoRollFrameState,
    deps: PianoRollRendererDeps,
    dirty: FrameDirty
): void {
    const sentinels = state.sentinels;
    sentinels.prevNotesRef.current = snapshot.notes;
    sentinels.prevOpenedNotesRef.current = snapshot.openedNotes;
    sentinels.prevMidiStateRef.current = snapshot.midiState;
    sentinels.prevTracksRef.current = snapshot.trackState;
    sentinels.prevSelIdsRef.current = snapshot.props.selectedNoteIds;
    sentinels.prevDragRef.current = deps.dragPreviewRef.current;
    sentinels.prevDrawPreviewRef.current = deps.drawPreviewRef.current;
    sentinels.prevRubberRef.current = deps.rubberBandRef.current;
    sentinels.prevLassoPathRef.current = dirty.lasso.path;
    sentinels.prevLassoLengthRef.current = dirty.lasso.length;
    sentinels.prevGhostRef.current = snapshot.props.showGhostNotes;
    sentinels.prevScrollRef.current = snapshot.scrollDevicePx;
    sentinels.prevPointedRef.current = deps.pointed.get();
}

function rebuildGridCache(state: PianoRollFrameState, snapshot: FrameSnapshot, dirty: FrameDirty): void {
    const cache = state.cache;
    const cached = cache.gridCacheRef.current;
    const gridCanvas = cached ?? createAttachedCanvas();
    // Held before anything can throw, so unmount always removes it.
    cache.gridCacheRef.current = gridCanvas;
    if (gridCanvas.width !== dirty.cacheDeviceWidth || gridCanvas.height !== snapshot.targetH) {
        gridCanvas.width = dirty.cacheDeviceWidth;
        gridCanvas.height = snapshot.targetH;
    }
    const gCtx = gridCanvas.getContext('2d');
    if (gCtx === null) {
        throw new TypeError('Piano roll grid canvas has no 2D context');
    }
    const windowStartPx = dirty.windowStartDevicePx / snapshot.dpr;
    const cacheWidth = dirty.cacheDeviceWidth / snapshot.dpr;
    // Opaque background over the whole cache, drawn before the content translate
    // so a reused grid canvas needs no clear.
    gCtx.setTransform(snapshot.dpr, 0, 0, snapshot.dpr, 0, 0);
    drawBackground(gCtx, cacheWidth, snapshot.height);
    // From here the cache draws in content coordinates.
    gCtx.translate(-windowStartPx, 0);
    gCtx.save();
    gCtx.translate(0, getPianoRollRowTop(0));
    drawNoteGrid({
        ctx: gCtx,
        visiblePitches: snapshot.visiblePitches,
        startPx: windowStartPx,
        widthPx: cacheWidth,
        beatWidth: snapshot.props.beatWidth,
        gridSnap: snapshot.props.gridSnap,
        scaleType: snapshot.props.scaleType,
        scaleRoot: snapshot.props.scaleRoot,
        rowHeight: snapshot.props.rowHeight,
        dpr: snapshot.dpr,
        originBeat: snapshot.originBeat,
        gridOriginBeat: snapshot.gridOriginBeat,
    });
    gCtx.restore();
    cache.gridCacheKeyRef.current = dirty.gridKey;
    cache.gridWindowStartRef.current = dirty.windowStartDevicePx;
}

function buildRowColorFor({ scaleType, scaleRoot }: MirroredProps): (pitch: number) => string {
    const scaleIntervals = getScaleIntervals(scaleType);
    const colors = resolveRowColors();
    return (pitch) => {
        if (isShadedRow({ pitch, scaleIntervals, scaleRoot })) {
            return colors.shaded;
        }
        return colors.plain;
    };
}

/** Notes of the other open clips, then the focused clip's own on top. */
function drawNoteLayers(
    ctx: CanvasRenderingContext2D,
    snapshot: FrameSnapshot,
    deps: PianoRollRendererDeps,
    audibleWindow: PianoRollClipWindow | undefined
): void {
    const shared = {
        ctx,
        audibleWindow,
        originBeat: snapshot.originBeat,
        pitchToRow: snapshot.pitchToRow,
        beatWidth: snapshot.props.beatWidth,
        selectedNoteIds: snapshot.props.selectedNoteIds,
        view: snapshot.view,
        dragPreview: deps.dragPreviewRef.current,
        rowHeight: snapshot.props.rowHeight,
        rowColorFor: buildRowColorFor(snapshot.props),
        pointedNoteId: deps.pointed.get()?.noteId ?? null,
    };
    if (snapshot.openedIds.length > 0 && snapshot.openedNotes && snapshot.tracks) {
        drawOpenedClipNotes({
            ...shared,
            notesByClipId: snapshot.openedNotes,
            tracks: snapshot.tracks,
            primaryClipId: snapshot.props.clipId,
            openedClipIds: snapshot.openedIds,
        });
    }
    drawActiveNotes({
        ...shared,
        notes: snapshot.notes,
        tracks: snapshot.tracks,
        trackId: snapshot.props.trackId,
        clipId: snapshot.props.clipId,
    });
}

function drawFrameLayers(
    ctx: CanvasRenderingContext2D,
    snapshot: FrameSnapshot,
    deps: PianoRollRendererDeps,
    lassoPath: PianoRollLassoPath | null
): void {
    // The primary clip's silent span is a background: other open
    // clips' notes sit at their own beats and play by their own
    // spans, so no note layer is painted over.
    const audibleWindow = snapshot.audibleWindow;
    drawSilentRegions({
        ctx,
        window: audibleWindow,
        beatWidth: snapshot.props.beatWidth,
        view: snapshot.view,
        noteAreaHeight: snapshot.noteAreaHeight,
        originBeat: snapshot.originBeat,
    });
    if (snapshot.props.showGhostNotes && snapshot.tracks) {
        drawGhostNotes({
            ctx,
            pitchToRow: snapshot.pitchToRow,
            beatWidth: snapshot.props.beatWidth,
            midiNotesByClipId: snapshot.midiState?.notesByClipId ?? null,
            tracks: snapshot.tracks,
            trackId: snapshot.props.trackId,
            clipId: snapshot.props.clipId,
            view: snapshot.view,
            rowHeight: snapshot.props.rowHeight,
            originBeat: snapshot.originBeat,
        });
    }
    drawNoteLayers(ctx, snapshot, deps, audibleWindow);
    if (snapshot.props.stepInput) {
        drawStepCursor({
            ctx,
            pitchToRow: snapshot.pitchToRow,
            stepBeat: snapshot.props.stepBeat,
            stepPitch: snapshot.props.stepPitch,
            beatWidth: snapshot.props.beatWidth,
            gridSnap: snapshot.props.gridSnap,
            view: snapshot.view,
            noteAreaHeight: snapshot.noteAreaHeight,
            rowHeight: snapshot.props.rowHeight,
            originBeat: snapshot.originBeat,
        });
    }
    drawNotePreview({
        ctx,
        pitchToRow: snapshot.pitchToRow,
        beatWidth: snapshot.props.beatWidth,
        preview: deps.drawPreviewRef.current,
        velocity: getDefaultNoteVelocity(),
        tracks: snapshot.tracks,
        trackId: snapshot.props.trackId,
        clipId: snapshot.props.clipId,
        rowHeight: snapshot.props.rowHeight,
        originBeat: snapshot.originBeat,
    });
    drawRubberBand(ctx, deps.rubberBandRef.current);
    drawPianoRollLasso(ctx, lassoPath);
}

type PaintFrameInput = {
    ctx: CanvasRenderingContext2D;
    snapshot: FrameSnapshot;
    state: PianoRollFrameState;
    deps: PianoRollRendererDeps;
    dirty: FrameDirty;
};

function paintFrame(input: PaintFrameInput): void {
    const { ctx, snapshot, state, deps, dirty } = input;
    // Reset transform before blitting (canvas resize clears it)
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const grid = state.cache.gridCacheRef.current;
    if (grid === null) {
        throw new TypeError('Piano roll grid cache is missing');
    }
    // Blit the cached grid at its own content origin, expressed in
    // this frame's canvas-local device pixels.
    ctx.drawImage(grid, dirty.windowStartDevicePx - snapshot.scrollDevicePx, 0);
    // Scale for HiDPI and shift the origin to the first visible
    // beat, so every dynamic layer below keeps drawing in absolute
    // content coordinates.
    ctx.setTransform(snapshot.dpr, 0, 0, snapshot.dpr, -snapshot.scrollDevicePx, 0);
    // Ghost notes + secondary open clips + active notes + overlays
    ctx.save();
    ctx.translate(0, getPianoRollRowTop(0));
    drawFrameLayers(ctx, snapshot, deps, dirty.lasso.path);
    ctx.restore();
}

export function renderPianoRollFrame(state: PianoRollFrameState, deps: PianoRollRendererDeps): void {
    const canvas = deps.canvasRef.current;
    if (!canvas) {
        return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return;
    }
    const snapshot = buildFrameSnapshot(state, deps);
    if (!snapshot) {
        return;
    }
    syncCanvasSize(canvas, snapshot);
    const dirty = resolveFrameDirty(snapshot, state, deps);
    if (!dirty.needsRepaint) {
        return;
    }
    rememberFrameState(snapshot, state, deps, dirty);
    if (dirty.gridDirty) {
        rebuildGridCache(state, snapshot, dirty);
    }
    paintRuler({
        ruler: deps.rulerRef.current,
        paintedScrollRef: state.sentinels.rulerScrollRef,
        gridDirty: dirty.gridDirty,
        dpr: snapshot.dpr,
        targetWidth: snapshot.targetW,
        viewportWidth: snapshot.viewportWidth,
        scrollPx: snapshot.scrollPx,
        scrollDevicePx: snapshot.scrollDevicePx,
        beatWidth: snapshot.props.beatWidth,
        originBeat: snapshot.originBeat,
        gridOriginBeat: snapshot.gridOriginBeat,
    });
    paintFrame({ ctx, snapshot, state, deps, dirty });
}

export function invalidatePianoRollFrame(state: PianoRollFrameState): void {
    const sentinels = state.sentinels;
    sentinels.prevNotesRef.current = null;
    sentinels.prevDragRef.current = undefined;
    sentinels.prevDrawPreviewRef.current = undefined;
    sentinels.prevRubberRef.current = undefined;
    sentinels.prevSelIdsRef.current = null;
    sentinels.prevGhostRef.current = null;
    sentinels.prevScrollRef.current = null;
}
