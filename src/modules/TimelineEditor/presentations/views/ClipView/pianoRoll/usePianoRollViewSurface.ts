import {
    type Dispatch,
    type ReactNode,
    type RefObject,
    type SetStateAction,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { useStore } from '#/infra/store/useStore';
import { CANVAS_EDITOR_COMMAND_EVENT, isCanvasEditorCommandRequest } from '#/modules/CommandInterface/useCases';
import { pianoRollGridStore, stepRecordStore } from '#/modules/MIDI/stores';
import {
    setPianoRollGridSnap,
    setStepRecordBeat,
    toggleStepRecordingForClip,
    type setPianoRollSelection,
} from '#/modules/MIDI/useCases';
import { projectStore } from '#/modules/Project/stores';

import {
    ROW_HEIGHT,
    type PianoRollLassoPath,
    getVisiblePitches,
    getPianoRollContentHeight,
    getPianoRollZoomAnchor,
    clampPianoRollScrollTop,
} from '../../../helpers/pianoRollConstants';
import { type PianoRollPointedSignal, createPianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';
import { type PianoRollChordType } from '../../../hooks/pianoRollInteractions/interactionModel';
import { usePianoRollInteractions } from '../../../hooks/usePianoRollInteractions';
import { usePianoRollOpeningScroll } from '../../../hooks/usePianoRollOpeningScroll';
import { usePianoRollRenderer } from '../../../hooks/usePianoRollRenderer';
import { type PianoRollTool } from '../toolbar/PianoRollToolKeys';

import { type PianoRollEditorProjection, usePianoRollEditorProjection } from './usePianoRollEditorProjection';

export type PianoRollProps = {
    clipId: string;
    trackId: string;
    /** Additional clip IDs to show simultaneously (multi-clip editing) */
    openedClipIds?: string[];
    selectedNoteIds: Set<string>;
    onSelectedNoteIdsChange: (
        change: SetStateAction<Set<string>>,
        projections: Parameters<typeof setPianoRollSelection>[3]
    ) => void;
    onScrollChange?: (scrollLeft: number) => void;
    onBeatWidthChange?: (beatWidth: number) => void;
    onContentWidthChange?: (contentWidth: number) => void;
    /** What the clip editor around the roll puts into the roll's tool row. */
    editor: {
        /** Reads which clip takes new notes from the context the roll provides around it. */
        clipSlot: ReactNode;
        firstLane: { shown: boolean; name: string; onToggle: () => void };
    };
};

export type PianoRollExpressionLaneName = 'velocity' | 'pressure' | 'slide' | 'pitchBend';

type PianoRollSurfaceRefs = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    rulerRef: RefObject<HTMLCanvasElement | null>;
    scrollRef: RefObject<HTMLDivElement | null>;
    expressionScrollRef: RefObject<HTMLDivElement | null>;
};

function usePianoRollSurfaceRefs(): PianoRollSurfaceRefs {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const rulerRef = useRef<HTMLCanvasElement>(null);
    // The scroll container is the piano roll's viewport: the renderer sizes the
    // canvas backing store from its `clientWidth` and draws from its
    // `scrollLeft`, and the interaction handlers add that same `scrollLeft` to
    // turn a pointer position into a beat.
    const scrollRef = useRef<HTMLDivElement>(null);
    // Scroll container for the expression view's velocity/pressure/slide/
    // pitch-bend panel, and the panel's viewport in exactly the sense
    // `scrollRef` is the roll's: `NotePropertyLane` sizes its backing store
    // from this element's `clientWidth` and draws from its `scrollLeft`. It is
    // a real scroll container, synced to the main canvas's `scrollLeft` in the
    // handler below, because `contentWidth` is unbounded — it tracks the clip's
    // real length, not a fixed zoom-independent cap. Both scroll containers live
    // in this component, so this one syncs them internally.
    const expressionScrollRef = useRef<HTMLDivElement>(null);
    return { canvasRef, rulerRef, scrollRef, expressionScrollRef };
}

type PianoRollViewportState = {
    zoom: number;
    setZoom: Dispatch<SetStateAction<number>>;
    rowHeight: number;
    setRowHeight: Dispatch<SetStateAction<number>>;
    gridSnap: number;
    setGridSnap: (gridSnap: number) => void;
    zoomAnchorRef: RefObject<number | null>;
};

function usePianoRollViewportState(scrollRef: RefObject<HTMLDivElement | null>): PianoRollViewportState {
    const [zoom, setZoom] = useState(1);
    const [rowHeight, setRowHeight] = useState(ROW_HEIGHT);
    const zoomAnchorRef = useRef<number | null>(null);
    useLayoutEffect(() => {
        const viewport = scrollRef.current;
        if (viewport && zoomAnchorRef.current !== null) {
            viewport.scrollTop = clampPianoRollScrollTop(zoomAnchorRef.current, viewport);
            zoomAnchorRef.current = null;
        }
    }, [rowHeight, scrollRef]);
    const { gridSnap } = useStore(pianoRollGridStore);
    return { zoom, setZoom, rowHeight, setRowHeight, gridSnap, setGridSnap: setPianoRollGridSnap, zoomAnchorRef };
}

type PianoRollProjectInputs = {
    keyRoot: number;
    scaleName: string;
    stepRecord: NonNullable<typeof stepRecordStore.value>;
};

function usePianoRollProjectInputs(): PianoRollProjectInputs {
    const { keyRoot, scaleName } = useStore(projectStore);
    const stepRecord = useStore(stepRecordStore);
    return { keyRoot, scaleName, stepRecord };
}

function usePianoRollViewModes(clipId: string, openedClipIds: string[] | undefined) {
    const [showGhostNotes, setShowGhostNotes] = useState(true);
    /** The tool that step recording, while it runs, stands in front of. */
    const [pointerTool, setPointerTool] = useState<Exclude<PianoRollTool, 'step'>>('select');
    const [chordType, setChordType] = useState<PianoRollChordType>('major');
    const [isFolded, setIsFolded] = useState(false);
    const [constrainToScale, setConstrainToScale] = useState(false);
    const [notePreviewEnabled, setNotePreviewEnabled] = useState(true);
    const [showExpressionView, setShowExpressionView] = useState(false);
    const [activeExpressionLane, setActiveExpressionLane] = useState<PianoRollExpressionLaneName>('velocity');
    /** The focused clip receives newly drawn notes; defaults to primary clipId */
    const [focusedClipId, setFocusedClipId] = useState<string>(clipId);
    const [previousClipId, setPreviousClipId] = useState<string>(clipId);
    if (previousClipId !== clipId) {
        setPreviousClipId(clipId);
        setFocusedClipId(clipId);
    }
    // The multi-selection behind `openedClipIds` can drop the focused clip
    // while this roll stays open (deselected or deleted in the arrangement).
    // A stale focus must not linger in the selector, so snap it back to the
    // primary clip. The interactions hook independently gates on the same
    // condition, so even a stale value between renders cannot route notes
    // into an unrendered clip.
    if (focusedClipId !== clipId && !(openedClipIds?.includes(focusedClipId) ?? false)) {
        setFocusedClipId(clipId);
    }
    return {
        showGhostNotes,
        setShowGhostNotes,
        pointerTool,
        setPointerTool,
        chordType,
        setChordType,
        isFolded,
        setIsFolded,
        constrainToScale,
        setConstrainToScale,
        notePreviewEnabled,
        setNotePreviewEnabled,
        showExpressionView,
        setShowExpressionView,
        activeExpressionLane,
        setActiveExpressionLane,
        focusedClipId,
        setFocusedClipId,
    };
}

function createSelectedNoteIdsSetter(
    onSelectedNoteIdsChange: PianoRollProps['onSelectedNoteIdsChange'],
    takeProjections: PianoRollEditorProjection['takeProjections']
): Dispatch<SetStateAction<Set<string>>> {
    return (change) => {
        let projections: Parameters<typeof setPianoRollSelection>[3] = [];
        if (takeProjections.size <= 256) {
            projections = Array.from(takeProjections, ([id, projection]) => ({ clipId: id, projection }));
        }
        onSelectedNoteIdsChange(change, projections);
    };
}

/** The one tool in use: step input while step recording runs, wherever it was started from. */
export function activePianoRollTool(stepActive: boolean, pointerTool: Exclude<PianoRollTool, 'step'>): PianoRollTool {
    return stepActive ? 'step' : pointerTool;
}

export function choosePianoRollTool(
    next: PianoRollTool,
    input: {
        clipId: string;
        stepActive: boolean;
        setPointerTool: (tool: Exclude<PianoRollTool, 'step'>) => void;
    }
): void {
    const { clipId, stepActive, setPointerTool } = input;
    if (next === 'step') {
        if (!stepActive) {
            toggleStepRecordingForClip({ clipId });
        }
        return;
    }
    if (stepActive) {
        toggleStepRecordingForClip({ clipId });
    }
    setPointerTool(next);
}

type PianoRollGestureRefs = {
    drawPreviewRef: RefObject<{ beat: number; pitch: number; duration: number } | null>;
    rubberBandRef: RefObject<{ x: number; y: number; w: number; h: number } | null>;
    lassoPathRef: RefObject<PianoRollLassoPath | null>;
    dragPreviewRef: RefObject<{
        noteIds: Set<string>;
        beatDelta: number;
        pitchDelta: number;
        durationOverride?: Map<string, number>;
        beatOverride?: Map<string, { beat: number; duration: number }>;
    } | null>;
};

function usePianoRollGestureRefs(): PianoRollGestureRefs {
    const drawPreviewRef = useRef<{ beat: number; pitch: number; duration: number } | null>(null);
    const rubberBandRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
    const lassoPathRef = useRef<PianoRollLassoPath | null>(null);
    const dragPreviewRef = useRef<{
        noteIds: Set<string>;
        beatDelta: number;
        pitchDelta: number;
        durationOverride?: Map<string, number>;
        beatOverride?: Map<string, { beat: number; duration: number }>;
    } | null>(null);
    return { drawPreviewRef, rubberBandRef, lassoPathRef, dragPreviewRef };
}

type SurfaceModelsInput = {
    props: PianoRollProps;
    refs: PianoRollSurfaceRefs;
    viewport: PianoRollViewportState;
    project: PianoRollProjectInputs;
    modes: ReturnType<typeof usePianoRollViewModes>;
    projection: PianoRollEditorProjection;
    beatWidth: number;
    setSelectedNoteIds: Dispatch<SetStateAction<Set<string>>>;
    pointed: PianoRollPointedSignal;
};

function buildRendererDeps(input: SurfaceModelsInput, refs: PianoRollGestureRefs) {
    const { props, refs: surfaceRefs, viewport, project, modes, projection, beatWidth } = input;
    return {
        canvasRef: surfaceRefs.canvasRef,
        rulerRef: surfaceRefs.rulerRef,
        pointed: input.pointed,
        scrollRef: surfaceRefs.scrollRef,
        notes: projection.notes,
        openedClipNotes: projection.openedClipNotes,
        clipId: props.clipId,
        trackId: props.trackId,
        openedClipIds: props.openedClipIds,
        beatWidth,
        rowHeight: viewport.rowHeight,
        gridSnap: viewport.gridSnap,
        scaleType: project.scaleName,
        scaleRoot: project.keyRoot,
        isFolded: modes.isFolded,
        selectedNoteIds: props.selectedNoteIds,
        stepInput: project.stepRecord.active,
        stepBeat: project.stepRecord.currentBeat,
        stepPitch: project.stepRecord.currentPitch,
        showGhostNotes: modes.showGhostNotes,
        drawPreviewRef: refs.drawPreviewRef,
        rubberBandRef: refs.rubberBandRef,
        lassoPathRef: refs.lassoPathRef,
        dragPreviewRef: refs.dragPreviewRef,
    };
}

function buildInteractionArgs(input: SurfaceModelsInput, refs: PianoRollGestureRefs, draw: () => void) {
    const { props, refs: surfaceRefs, viewport, project, modes, projection, beatWidth, setSelectedNoteIds } = input;
    const tool = activePianoRollTool(project.stepRecord.active, modes.pointerTool);
    return {
        canvasRef: surfaceRefs.canvasRef,
        scrollRef: surfaceRefs.scrollRef,
        pointed: input.pointed,
        clipId: props.clipId,
        trackId: props.trackId,
        originBeat: projection.originBeat,
        gridOriginBeat: projection.gridOriginBeat,
        notes: projection.notes,
        openedClipNotes: projection.openedClipNotes,
        takeProjections: projection.takeProjections,
        focusedClipId: modes.focusedClipId,
        beatWidth,
        rowHeight: viewport.rowHeight,
        gridSnap: viewport.gridSnap,
        scaleType: project.scaleName,
        scaleRoot: project.keyRoot,
        isFolded: modes.isFolded,
        stepInput: project.stepRecord.active,
        stepBeat: project.stepRecord.currentBeat,
        setStepBeat: setStepRecordBeat,
        chordMode: tool === 'chord',
        chordType: modes.chordType,
        paintMode: tool === 'paint',
        lassoMode: tool === 'lasso',
        selectedNoteIds: props.selectedNoteIds,
        setSelectedNoteIds,
        setZoom: viewport.setZoom,
        draw,
        drawPreviewRef: refs.drawPreviewRef,
        rubberBandRef: refs.rubberBandRef,
        lassoPathRef: refs.lassoPathRef,
        dragPreviewRef: refs.dragPreviewRef,
        constrainToScale: modes.constrainToScale,
        notePreviewEnabled: modes.notePreviewEnabled,
    };
}

type NativeEditInput = {
    canvasRef: RefObject<HTMLCanvasElement | null>;
    notes: PianoRollEditorProjection['notes'];
    openedClipNotes: PianoRollEditorProjection['openedClipNotes'];
    setSelectedNoteIds: Dispatch<SetStateAction<Set<string>>>;
};

function usePianoRollNativeEditCommands(input: NativeEditInput): void {
    const { canvasRef, notes, openedClipNotes, setSelectedNoteIds } = input;
    // The native application menu cannot synthesize a keyboard event: its
    // mouse clicks are explicit editor commands. Keep the command at the
    // focused Piano Roll boundary so arrangement editing never steals it.
    const handleNativeEdit = useEffectEvent((event: Event): void => {
        const request =
            event instanceof CustomEvent && isCanvasEditorCommandRequest(event.detail) ? event.detail : undefined;
        if (request?.action === 'edit:deselect-all') {
            setSelectedNoteIds(new Set());
            request.handled = true;
            return;
        }
        if (request?.action !== 'edit:select-all') {
            return;
        }
        const allIds = new Set(notes.map((note) => note.id));
        for (const openedNotes of Object.values(openedClipNotes ?? {})) {
            for (const note of openedNotes) {
                allIds.add(note.id);
            }
        }
        setSelectedNoteIds(allIds);
        request.handled = true;
    });
    useEffect(() => {
        const canvas = canvasRef.current;
        if (canvas === null) {
            return undefined;
        }
        const listener = (event: Event): void => handleNativeEdit(event);
        canvas.addEventListener(CANVAS_EDITOR_COMMAND_EVENT, listener);
        return () => canvas.removeEventListener(CANVAS_EDITOR_COMMAND_EVENT, listener);
    }, [canvasRef]);
}

function usePianoRollSurfaceModels(input: SurfaceModelsInput) {
    const refs = usePianoRollGestureRefs();
    const draw = usePianoRollRenderer(buildRendererDeps(input, refs));
    const handlers = usePianoRollInteractions(buildInteractionArgs(input, refs, draw));
    usePianoRollNativeEditCommands({
        canvasRef: input.refs.canvasRef,
        notes: input.projection.notes,
        openedClipNotes: input.projection.openedClipNotes,
        setSelectedNoteIds: input.setSelectedNoteIds,
    });
    return { ...refs, draw, ...handlers };
}

type OpeningStateInput = {
    scrollRef: RefObject<HTMLDivElement | null>;
    clipId: string;
    notes: PianoRollEditorProjection['notes'];
    scaleName: string;
    keyRoot: number;
    isFolded: boolean;
    rowHeight: number;
    setRowHeight: Dispatch<SetStateAction<number>>;
    zoomAnchorRef: RefObject<number | null>;
    beatWidth: number;
    originBeat: number;
};

function usePianoRollOpeningState(input: OpeningStateInput) {
    const {
        scrollRef,
        clipId,
        notes,
        scaleName,
        keyRoot,
        isFolded,
        rowHeight,
        setRowHeight,
        zoomAnchorRef,
        beatWidth,
        originBeat,
    } = input;
    const visiblePitches = getVisiblePitches(scaleName, keyRoot, isFolded);
    const contentHeight = getPianoRollContentHeight(visiblePitches.length, rowHeight);
    const openingScroll = usePianoRollOpeningScroll({
        scrollRef,
        clipId,
        notes,
        visiblePitches,
        beatWidth,
        rowHeight,
        originBeat,
    });
    const changeRowHeight = (height: number): void => {
        openingScroll.settle();
        if (height === rowHeight) {
            return;
        }
        const viewport = scrollRef.current;
        if (viewport) {
            zoomAnchorRef.current = getPianoRollZoomAnchor(viewport.scrollTop, rowHeight, height);
        }
        setRowHeight(height);
    };
    return { visiblePitches, contentHeight, openingScroll, changeRowHeight };
}

export type PianoRollViewSurface = {
    props: PianoRollProps;
    refs: PianoRollSurfaceRefs;
    viewport: PianoRollViewportState;
    project: PianoRollProjectInputs;
    modes: ReturnType<typeof usePianoRollViewModes>;
    projection: PianoRollEditorProjection;
    beatWidth: number;
    setSelectedNoteIds: Dispatch<SetStateAction<Set<string>>>;
    models: ReturnType<typeof usePianoRollSurfaceModels>;
    opening: ReturnType<typeof usePianoRollOpeningState>;
    pointed: PianoRollPointedSignal;
};

export function usePianoRollViewSurface(props: PianoRollProps): PianoRollViewSurface {
    const refs = usePianoRollSurfaceRefs();
    const viewport = usePianoRollViewportState(refs.scrollRef);
    const project = usePianoRollProjectInputs();
    const modes = usePianoRollViewModes(props.clipId, props.openedClipIds);
    const beatWidth = Math.max(1, 40 * viewport.zoom);
    const projection = usePianoRollEditorProjection({
        props,
        beatWidth,
        scrollRef: refs.scrollRef,
    });
    const setSelectedNoteIds = createSelectedNoteIdsSetter(props.onSelectedNoteIdsChange, projection.takeProjections);
    const [pointed] = useState(createPianoRollPointedSignal);
    const models = usePianoRollSurfaceModels({
        props,
        refs,
        viewport,
        project,
        modes,
        projection,
        beatWidth,
        setSelectedNoteIds,
        pointed,
    });
    const opening = usePianoRollOpeningState({
        scrollRef: refs.scrollRef,
        clipId: props.clipId,
        notes: projection.notes,
        scaleName: project.scaleName,
        keyRoot: project.keyRoot,
        isFolded: modes.isFolded,
        rowHeight: viewport.rowHeight,
        setRowHeight: viewport.setRowHeight,
        zoomAnchorRef: viewport.zoomAnchorRef,
        beatWidth,
        originBeat: projection.originBeat,
    });
    return {
        props,
        refs,
        viewport,
        project,
        modes,
        projection,
        beatWidth,
        setSelectedNoteIds,
        models,
        opening,
        pointed,
    };
}
