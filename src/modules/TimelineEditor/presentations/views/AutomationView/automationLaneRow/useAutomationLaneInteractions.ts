import {
    type Dispatch,
    type KeyboardEvent,
    type MouseEvent,
    type RefObject,
    type SetStateAction,
    useEffect,
    useRef,
    useState,
} from 'react';

import {
    addAutomationPoint,
    adjustYZoom,
    deleteSelectedPoints,
    hasPendingGainRecordingHistory,
    insertAutomationLanePoints,
    removeAutomationPoint,
    removeAutomationPointAtBeat,
} from '#/modules/Automation/useCases';
import { pushUndoEntry } from '#/modules/Command/useCases';
import { captureGestureBeat } from '#/modules/Transport/stores';
import { isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import {
    type AutomationCurveType,
    type AutomationLane,
    type AutomationPoint,
} from '../../../../models/AutomationViewTypes';
import {
    applyCurveSelect,
    insertAutomationPointPreservingShape,
    onDrawMouseDown,
    onPointMouseDown as startPointDrag,
    onRubberBandStart,
    onTensionMouseDown as startTensionDrag,
} from '../../../helpers/automationDrag';
import { keepUnchangedSelection } from '../../../helpers/keepUnchangedSelection';
import { refuseLinkedAutomationLaneEdit } from '../../../helpers/refuseLinkedAutomationLaneEdit';
import { removeAutomationLaneWithUndo } from '../../../helpers/removeAutomationLaneWithUndo';

import {
    type AutomationCoordFns,
    type LaneGeometry,
    type RubberBand,
    type TensionDrag,
    type TensionHandle,
} from './rowGeometry';

export type AutomationShapeType = 'sine' | 'triangle' | 'sawtooth-up' | 'sawtooth-down' | 'square' | 'random';

export type AutomationContextMenuState = {
    x: number;
    y: number;
    beat: number;
    section: 'curve' | 'shape' | null;
};

export type AutomationLaneRowState = {
    dragPointBeat: number | null;
    setDragPointBeat: Dispatch<SetStateAction<number | null>>;
    hoveredBeat: number | null;
    setHoveredBeat: Dispatch<SetStateAction<number | null>>;
    pressedPoint: AutomationPoint | null;
    setPressedPoint: Dispatch<SetStateAction<AutomationPoint | null>>;
    pressedRingKey: string | null;
    setPressedRingKey: Dispatch<SetStateAction<string | null>>;
    enteredPoint: AutomationPoint | null;
    setEnteredPoint: Dispatch<SetStateAction<AutomationPoint | null>>;
    selectedPoints: number[];
    setSelectedPoints: Dispatch<SetStateAction<number[]>>;
    rubberBand: RubberBand | null;
    setRubberBand: Dispatch<SetStateAction<RubberBand | null>>;
    tensionDrag: TensionDrag | null;
    setTensionDrag: Dispatch<SetStateAction<TensionDrag | null>>;
    contextMenu: AutomationContextMenuState | null;
    setContextMenu: Dispatch<SetStateAction<AutomationContextMenuState | null>>;
};

export type AutomationLaneRowRefs = {
    svgRef: RefObject<SVGSVGElement | null>;
    rowRef: RefObject<HTMLDivElement | null>;
    setActiveDragCancel: (cancel: (() => void) | null) => void;
};

export const useAutomationLaneState = (): AutomationLaneRowState => {
    const [dragPointBeat, setDragPointBeat] = useState<number | null>(null);
    const [hoveredBeat, setHoveredBeat] = useState<number | null>(null);
    const [pressedPoint, setPressedPoint] = useState<AutomationPoint | null>(null);
    const [enteredPoint, setEnteredPoint] = useState<AutomationPoint | null>(null);
    const [pressedRingKey, setPressedRingKey] = useState<string | null>(null);
    const [selectedPoints, setSelectedPoints] = useState<number[]>([]);
    const [rubberBand, setRubberBand] = useState<RubberBand | null>(null);
    const [tensionDrag, setTensionDrag] = useState<TensionDrag | null>(null);
    const [contextMenu, setContextMenu] = useState<AutomationContextMenuState | null>(null);

    return {
        dragPointBeat,
        setDragPointBeat,
        hoveredBeat,
        setHoveredBeat,
        pressedPoint,
        setPressedPoint,
        pressedRingKey,
        setPressedRingKey,
        enteredPoint,
        setEnteredPoint,
        selectedPoints,
        setSelectedPoints,
        rubberBand,
        setRubberBand,
        tensionDrag,
        setTensionDrag,
        contextMenu,
        setContextMenu,
    };
};

export const useAutomationLaneRefs = (laneId: string): AutomationLaneRowRefs => {
    const svgRef = useRef<SVGSVGElement>(null);
    const rowRef = useRef<HTMLDivElement>(null);
    // Cancel handle for whatever `automationDrag` gesture is currently live (at
    // most one at a time — the mouse can only drag one thing). Only mouseup or
    // Escape normally tear a gesture's listeners down; this lets the unmount
    // effect below do the same when the row disappears mid-drag (e.g. the lane
    // is removed while one of its points is being dragged).
    const activeDragCancelRef = useRef<(() => void) | null>(null);

    // Tears down a still-live drag's global listeners if this row unmounts
    // before mouseup or Escape does — otherwise they leak on `window` bound
    // to a closure over props/state from an instance that no longer exists.
    useEffect(() => {
        return () => {
            activeDragCancelRef.current?.();
        };
    }, []);

    // ── Y-axis zoom ───────────────────────────────────────────────────────────
    // Attached imperatively and non-passively: React registers `wheel` at its
    // root container with `{ passive: true }`, so a `preventDefault()` inside a
    // JSX `onWheel` prop cannot stop the browser also acting on the gesture.
    // Only the alt branch cancels; a plain wheel still scrolls the lane.
    useEffect(() => {
        const row = rowRef.current;
        if (!row) {
            return undefined;
        }
        const onWheel = (event: globalThis.WheelEvent): void => {
            if (!event.altKey) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            adjustYZoom(laneId, event.deltaY > 0 ? -1 : 1);
        };
        row.addEventListener('wheel', onWheel, { passive: false });
        return () => {
            row.removeEventListener('wheel', onWheel);
        };
    }, [laneId]);

    const setActiveDragCancel = (cancel: (() => void) | null): void => {
        activeDragCancelRef.current = cancel;
    };

    return { svgRef, rowRef, setActiveDragCancel };
};

export type AutomationLaneInteractionOptions = {
    lane: AutomationLane;
    geometry: LaneGeometry;
    state: AutomationLaneRowState;
    refs: AutomationLaneRowRefs;
    coords: AutomationCoordFns;
    isDrawMode: boolean;
    snapValue: number;
};

type SurfacePointerHandlers = {
    handleMouseDown: (event: MouseEvent<HTMLDivElement>) => void;
    handleContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
};

const buildAutomationLaneSurfacePointer = (options: AutomationLaneInteractionOptions): SurfacePointerHandlers => {
    const { lane, geometry, state, refs, coords, isDrawMode, snapValue } = options;
    const isOnCurveSurface = (target: EventTarget): boolean =>
        target instanceof Node && refs.svgRef.current !== null && refs.svgRef.current.contains(target);

    const handleMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
        if (event.button !== 0 || !isOnCurveSurface(event.target)) {
            return;
        }
        if (isDrawMode) {
            refs.setActiveDragCancel(onDrawMouseDown(event, lane, snapValue, coords));
            return;
        }
        refs.setActiveDragCancel(onRubberBandStart(event, lane, state.setRubberBand, state.setSelectedPoints, coords));
    };

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        if (!isOnCurveSurface(event.target) || (event.target as Element).closest('[data-auto-point]')) {
            return;
        }
        event.preventDefault();
        const rect = coords.getRect();
        if (!rect) {
            return;
        }
        const beat = Math.max(0, geometry.xToBeat(event.clientX - rect.left));
        state.setContextMenu({ x: event.clientX, y: event.clientY, beat, section: 'shape' });
    };

    return { handleMouseDown, handleContextMenu };
};

export type AutomationLanePointHandlers = {
    onPointMouseDown: (point: AutomationPoint, event: MouseEvent<SVGCircleElement>) => void;
    onPointDoubleClick: (pointBeat: number, event: MouseEvent<SVGCircleElement>) => void;
    onPointContextMenu: (pointBeat: number, event: MouseEvent<SVGCircleElement>) => void;
    onPointMouseEnter: (point: AutomationPoint) => void;
    onPointMouseLeave: () => void;
    onTensionMouseDown: (ring: TensionHandle, event: MouseEvent<SVGCircleElement>) => void;
};

const createPointDoubleClickHandler =
    (lane: AutomationLane, state: AutomationLaneRowState) =>
    (pointBeat: number, event: MouseEvent<SVGCircleElement>): void => {
        event.stopPropagation();
        if (refuseLinkedAutomationLaneEdit(lane.id)) {
            return;
        }
        const removed = lane.points.filter((param) => param.beat === pointBeat);
        if (removed.length === 0) {
            return;
        }
        const commitRemovalHistory = (): void => {
            pushUndoEntry(
                'Delete automation point',
                () => {
                    if (refuseLinkedAutomationLaneEdit(lane.id)) {
                        return;
                    }
                    for (const point of removed) {
                        addAutomationPoint(lane.id, point);
                    }
                },
                () => {
                    if (refuseLinkedAutomationLaneEdit(lane.id)) {
                        return;
                    }
                    removeAutomationPoint(lane.id, pointBeat);
                }
            );
            state.setSelectedPoints((prev) =>
                keepUnchangedSelection(
                    prev,
                    prev.filter((b) => b !== pointBeat)
                )
            );
        };
        if (hasPendingGainRecordingHistory(lane.id)) {
            void removeAutomationPointAtBeat(lane.id, removed, commitRemovalHistory);
            return;
        }
        removeAutomationPoint(lane.id, pointBeat);
        commitRemovalHistory();
    };

const buildAutomationLanePointHandlers = (options: AutomationLaneInteractionOptions): AutomationLanePointHandlers => {
    const { lane, state, refs, coords } = options;

    const onPointMouseDown = (point: AutomationPoint, event: MouseEvent<SVGCircleElement>): void => {
        state.setPressedPoint(point);
        refs.setActiveDragCancel(
            startPointDrag(
                point.beat,
                event,
                lane,
                state.setDragPointBeat,
                state.setSelectedPoints,
                coords,
                point.id,
                state.selectedPoints
            )
        );
    };

    const onPointContextMenu = (pointBeat: number, event: MouseEvent<SVGCircleElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        state.setContextMenu({ x: event.clientX, y: event.clientY, beat: pointBeat, section: null });
    };

    const onPointDoubleClick = createPointDoubleClickHandler(lane, state);

    const onTensionMouseDown = (ring: TensionHandle, event: MouseEvent<SVGCircleElement>): void => {
        state.setPressedRingKey(ring.key);
        refs.setActiveDragCancel(startTensionDrag(ring.point, event, lane, state.setTensionDrag));
    };

    const onPointMouseEnter = (point: AutomationPoint): void => {
        state.setHoveredBeat(point.beat);
        state.setEnteredPoint(point);
    };

    const onPointMouseLeave = (): void => {
        state.setHoveredBeat(null);
    };

    return {
        onPointMouseDown,
        onPointDoubleClick,
        onPointContextMenu,
        onPointMouseEnter,
        onPointMouseLeave,
        onTensionMouseDown,
    };
};

export type AutomationLaneMenuActions = {
    handleCloseLane: () => void;
    handleCurveSelect: (curve: AutomationCurveType) => void;
    handleShapeInsert: (shape: AutomationShapeType) => void;
};

const buildAutomationLaneMenuActions = (options: AutomationLaneInteractionOptions): AutomationLaneMenuActions => {
    const { lane, state } = options;

    const handleCloseLane = (): void => {
        removeAutomationLaneWithUndo(lane.id);
    };

    const handleCurveSelect = (curve: AutomationCurveType): void => {
        if (!state.contextMenu) {
            return;
        }
        applyCurveSelect(lane.id, state.contextMenu.beat, curve);
        state.setContextMenu(null);
    };

    const handleShapeInsert = (shape: AutomationShapeType): void => {
        if (state.contextMenu) {
            const { beat } = state.contextMenu;
            void insertAutomationLanePoints(lane, { kind: 'shape', shape, startBeat: beat, endBeat: beat + 4 });
            state.setContextMenu(null);
        }
    };

    return { handleCloseLane, handleCurveSelect, handleShapeInsert };
};

const buildAutomationLaneKeyboard = (
    options: AutomationLaneInteractionOptions
): { handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void } => {
    const { lane, geometry, state } = options;

    const insertPointAtPlayhead = (): void => {
        insertAutomationPointPreservingShape(lane.id, captureGestureBeat());
    };

    const openShapeMenuAtPlayhead = (laneElement: HTMLElement): void => {
        const beat = captureGestureBeat();
        const rect = laneElement.getBoundingClientRect();
        const x = rect.left + Math.min(Math.max(geometry.beatToX(beat), 0), rect.width);
        state.setContextMenu({ x, y: rect.bottom, beat, section: 'shape' });
    };

    const handleLaneCursorKey = (event: KeyboardEvent<HTMLDivElement>): boolean => {
        if (event.target !== event.currentTarget) {
            return false;
        }
        const isPlainEnter =
            event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
        const opensMenu = event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
        if (!isPlainEnter && !opensMenu) {
            return false;
        }
        event.preventDefault();
        event.stopPropagation();
        if (isPlainEnter) {
            insertPointAtPlayhead();
        } else {
            openShapeMenuAtPlayhead(event.currentTarget);
        }
        return true;
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (handleLaneCursorKey(event)) {
            return;
        }
        const isDelete = event.key === 'Delete' || event.key === 'Backspace';
        if (isDelete && state.selectedPoints.length > 0) {
            event.preventDefault();
            if (refuseLinkedAutomationLaneEdit(lane.id)) {
                return;
            }
            deleteSelectedPoints(lane.id, state.selectedPoints);
            state.setSelectedPoints([]);
        }
        if (event.key === 'a' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            const beats = lane.points.map((param) => param.beat);
            state.setSelectedPoints((prev) => keepUnchangedSelection(prev, beats));
        }
        // A live drag owns Escape: it cancels itself, and the selection being dragged stays. Once
        // none is live, only the plain press the drag owners act on clears it, so a held key's
        // repeat after the cancel cannot drop the selection.
        if (isPlainEscapePress(event) && !isDragGestureActive()) {
            state.setSelectedPoints((prev) => keepUnchangedSelection(prev, []));
        }
    };

    return { handleKeyDown };
};

export type AutomationLaneInteractions = SurfacePointerHandlers &
    AutomationLanePointHandlers &
    AutomationLaneMenuActions & {
        handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    };

export const buildAutomationLaneInteractions = (
    options: Omit<AutomationLaneInteractionOptions, 'coords'>
): AutomationLaneInteractions => {
    const coords: AutomationCoordFns = {
        getRect: () => options.refs.svgRef.current?.getBoundingClientRect(),
        xToBeat: options.geometry.xToBeat,
        yToValue: options.geometry.yToValue,
    };
    const withCoords: AutomationLaneInteractionOptions = { ...options, coords };
    const surface = buildAutomationLaneSurfacePointer(withCoords);
    const points = buildAutomationLanePointHandlers(withCoords);
    const actions = buildAutomationLaneMenuActions(withCoords);
    const keyboard = buildAutomationLaneKeyboard(withCoords);
    return { ...surface, ...points, ...actions, ...keyboard };
};
