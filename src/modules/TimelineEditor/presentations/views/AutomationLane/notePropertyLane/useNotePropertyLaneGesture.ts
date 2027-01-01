import { type PointerEvent, type RefObject, useRef } from 'react';

import { refuseNoteEditOnFrozenTrack } from '../../../helpers/refuseNoteEditOnFrozenTrack';
import { type LanePointerPosition, type LaneDragSession } from '../../../hooks/useLaneDragSession';
import { hitNoteAtX } from '../../../renderers/notePropertyLane/notePropertyLaneRenderer';

import {
    type GestureStartValues,
    type LaneNoteEntry,
    type NotePropertyReader,
    type NotePropertyWriter,
    type PianoRollTakeNotes,
    captureInitialValues,
    collectUndoChanges,
    frozenOwnerOf,
    laneYForValue,
    pushGestureUndo,
    rampAnchors,
    replayChanges,
    storedIdFor,
    valueFromLaneY,
    writeValueRamp,
} from './notePropertyLaneModel';

export type NotePropertyLaneGestureOptions = NotePropertyLaneGestureBase & NotePropertyReader & NotePropertyWriter;

type NotePropertyLaneGestureBase = {
    clipId: string | null;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    scrollRef: RefObject<HTMLElement | null>;
    laneNotes: LaneNoteEntry[];
    selectedNoteIds: ReadonlySet<string>;
    selectedEntries: LaneNoteEntry[];
    sortedSelected: LaneNoteEntry[];
    beatWidth: number;
    originBeat?: number;
    hasActiveDrag: () => boolean;
    beginDrag: (session: LaneDragSession) => void;
    undoLabel: string;
    takeProjections?: ReadonlyMap<string, PianoRollTakeNotes>;
    setFrozenValue?: (viewId: string, value: number) => void;
};

type FrozenValueWriter = {
    writeValue: (ownerClipId: string, viewId: string, value: number) => void;
    commitFrozenValues: () => void;
    revertGesture: (initialValues: GestureStartValues) => void;
};

type FrozenValueInput = {
    pendingFrozenValuesRef: RefObject<Map<string, number>>;
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined;
    setFrozenValue: ((viewId: string, value: number) => void) | undefined;
    property: NotePropertyReader & NotePropertyWriter;
};

const createFrozenValueWriter = ({
    pendingFrozenValuesRef,
    takeProjections,
    setFrozenValue,
    property,
}: FrozenValueInput): FrozenValueWriter => {
    const frozenOwner = (viewId: string) => frozenOwnerOf(takeProjections, viewId);
    const storedId = (viewId: string): string => storedIdFor(takeProjections, viewId);
    const writeValue = (ownerClipId: string, viewId: string, value: number): void => {
        if (frozenOwner(viewId)) {
            pendingFrozenValuesRef.current.set(viewId, value);
        } else {
            property.setValue(ownerClipId, storedId(viewId), value);
        }
    };
    const commitFrozenValues = (): void => {
        const committedRows = new Set<string>();
        for (const [viewId, value] of pendingFrozenValuesRef.current) {
            const owner = frozenOwner(viewId);
            if (!owner) {
                continue;
            }
            const key = JSON.stringify([owner.sourceClipId, owner.row.id]);
            if (!committedRows.has(key)) {
                committedRows.add(key);
                setFrozenValue?.(viewId, value);
            }
        }
        pendingFrozenValuesRef.current.clear();
    };
    /**
     * Put the notes back as they were at the press, with no undo entry. Frozen-take values were only
     * buffered, so dropping the buffer reverts them; every stored value the gesture changed, the
     * press's own write included, goes back through the same setter its undo uses.
     */
    const revertGesture = (initialValues: GestureStartValues): void => {
        pendingFrozenValuesRef.current.clear();
        replayChanges(collectUndoChanges(initialValues, property), 'oldVal', property, property.setValues);
    };
    return { writeValue, commitFrozenValues, revertGesture };
};

type GestureBaseContext = NotePropertyLaneGestureOptions & {
    pendingFrozenValuesRef: RefObject<Map<string, number>>;
};
type GestureContext = GestureBaseContext & { frozen: FrozenValueWriter };

const buildGestureContext = (context: GestureBaseContext): GestureContext => ({
    ...context,
    frozen: createFrozenValueWriter({
        pendingFrozenValuesRef: context.pendingFrozenValuesRef,
        takeProjections: context.takeProjections,
        setFrozenValue: context.setFrozenValue,
        property: context,
    }),
});

const toLanePoint = (context: GestureContext, clientX: number, clientY: number): { x: number; y: number } => {
    const canvasLeft = context.canvasRef.current?.getBoundingClientRect().left ?? 0;
    const containerTop = context.containerRef.current?.getBoundingClientRect().top ?? 0;
    return {
        x: clientX - canvasLeft + (context.scrollRef.current?.scrollLeft ?? 0),
        y: clientY - containerTop,
    };
};

type GestureStart = {
    context: GestureContext;
    event: PointerEvent<HTMLCanvasElement>;
    canvas: HTMLCanvasElement;
    valueAt: (position: LanePointerPosition) => number;
};

const startShiftRamp = ({ context, event, canvas, valueAt }: GestureStart): void => {
    const anchors = rampAnchors(context.sortedSelected);
    if (anchors === null) {
        return;
    }
    const firstNote = anchors.first.note;
    const initialValues = captureInitialValues(context.sortedSelected, context, context.takeProjections);
    const startVal = context.getValue(firstNote);

    const applyRamp = (endVal: number): void => {
        writeValueRamp({
            entries: context.sortedSelected,
            firstNote,
            startValue: startVal,
            endValue: endVal,
            writeValue: context.frozen.writeValue,
        });
    };

    const onCommit = (): void => {
        context.frozen.commitFrozenValues();
        const changes = collectUndoChanges(initialValues, context);
        pushGestureUndo({
            changes,
            label: `${context.undoLabel} ramp`,
            writer: context,
        });
    };

    context.beginDrag({
        pointerId: event.pointerId,
        captureTarget: canvas,
        move: (position) => applyRamp(valueAt(position)),
        commit: onCommit,
        cancel: () => context.frozen.revertGesture(initialValues),
    });
    // Apply initial ramp from anchor position — only once the gesture has an owner.
    applyRamp(valueAt(event));
};

type PaintDragStart = GestureStart & { height: number; pressedEntry: LaneNoteEntry };

const startPaintDrag = ({ context, event, canvas, valueAt, height, pressedEntry }: PaintDragStart): void => {
    const origValues = captureInitialValues(context.laneNotes, context, context.takeProjections);

    const onMove = (position: LanePointerPosition): void => {
        const point = toLanePoint(context, position.clientX, position.clientY);
        // Paint the note currently under the cursor (horizontal movement)
        const entryAtX = hitNoteAtX({
            laneNotes: context.laneNotes,
            mx: point.x,
            beatWidth: context.beatWidth,
            selectedNoteIds: context.selectedNoteIds,
            originBeat: context.originBeat,
        });
        if (entryAtX) {
            context.frozen.writeValue(entryAtX.clipId, entryAtX.note.id, valueFromLaneY(point.y, height));
        }
    };

    const onCommit = (): void => {
        context.frozen.commitFrozenValues();
        const changes = collectUndoChanges(origValues, context);
        pushGestureUndo({ changes, label: context.undoLabel, writer: context });
    };

    context.beginDrag({
        pointerId: event.pointerId,
        captureTarget: canvas,
        move: onMove,
        commit: onCommit,
        cancel: () => context.frozen.revertGesture(origValues),
    });
    context.frozen.writeValue(pressedEntry.clipId, pressedEntry.note.id, valueAt(event));
};

const onCanvasPointerDown = (base: GestureBaseContext, event: PointerEvent<HTMLCanvasElement>): void => {
    // Primary contact only — the right button opens the piano roll's context menu.
    if (!base.clipId || base.hasActiveDrag() || event.button !== 0) {
        return;
    }
    const context = buildGestureContext(base);
    const canvas = context.canvasRef.current;
    const container = context.containerRef.current;
    if (!canvas || !container) {
        return;
    }
    const h = container.getBoundingClientRect().height;
    const hitNote = hitNoteAtX({
        laneNotes: context.laneNotes,
        mx: toLanePoint(context, event.clientX, event.clientY).x,
        beatWidth: context.beatWidth,
        selectedNoteIds: context.selectedNoteIds,
        originBeat: context.originBeat,
    });

    // A paint drag can reach any lane note and a shift ramp every selected one.
    if (!hitNote || refuseNoteEditOnFrozenTrack(context.laneNotes.map((entry) => entry.clipId))) {
        return;
    }

    /** Property value under a pointer, whatever element it was captured on. */
    const valueAt = (position: LanePointerPosition): number =>
        valueFromLaneY(toLanePoint(context, position.clientX, position.clientY).y, h);

    // ── A7: Shift+drag ramp ────────────────────────────────────────────
    if (event.shiftKey && context.sortedSelected.length >= 2) {
        startShiftRamp({ context, event, canvas, valueAt });
        return;
    }

    // ── A8: Continuous velocity painting (single or drag-through) ─────
    startPaintDrag({ context, event, canvas, valueAt, height: h, pressedEntry: hitNote });
};

const onRampPointerDown = (
    base: GestureBaseContext,
    side: 'left' | 'right',
    event: PointerEvent<HTMLDivElement>
): void => {
    // Primary contact only — the right button opens the piano roll's context menu.
    if (!base.clipId || base.hasActiveDrag() || event.button !== 0) {
        return;
    }
    const context = buildGestureContext(base);
    const container = context.containerRef.current;
    if (
        !container ||
        context.sortedSelected.length < 2 ||
        refuseNoteEditOnFrozenTrack(context.selectedEntries.map((entry) => entry.clipId))
    ) {
        return;
    }

    event.stopPropagation();
    event.preventDefault();

    const anchors = rampAnchors(context.sortedSelected);
    if (anchors === null) {
        return;
    }
    const firstNote = anchors.first.note;
    const lastNote = anchors.last.note;
    const h = container.getBoundingClientRect().height;
    const startLeftVal = context.getValue(firstNote);
    const startRightVal = context.getValue(lastNote);
    const initialValues = captureInitialValues(context.sortedSelected, context, context.takeProjections);
    const captureTarget = event.currentTarget;
    const pressedValue = side === 'left' ? startLeftVal : startRightVal;
    const pressY = event.clientY;
    // Only a written ramp is taken back, so a sideways move leaves an edit from elsewhere alone.
    let hasWrittenRamp = false;

    const onMove = (position: LanePointerPosition): void => {
        // A ramp at its press height is the notes as they were: writing the line again would move
        // the notes off it and round values finer than the lane shows.
        if (position.clientY === pressY) {
            if (hasWrittenRamp) {
                context.frozen.revertGesture(initialValues);
                hasWrittenRamp = false;
            }
            return;
        }
        const newVal = valueFromLaneY(laneYForValue(pressedValue, h) + position.clientY - pressY, h);
        let currentLeft = startLeftVal;
        let currentRight = startRightVal;
        if (side === 'left') {
            currentLeft = newVal;
        }
        if (side === 'right') {
            currentRight = newVal;
        }
        writeValueRamp({
            entries: context.sortedSelected,
            firstNote,
            startValue: currentLeft,
            endValue: currentRight,
            writeValue: context.frozen.writeValue,
        });
        hasWrittenRamp = true;
    };

    const onCommit = (): void => {
        context.frozen.commitFrozenValues();
        const changes = collectUndoChanges(initialValues, context);
        pushGestureUndo({
            changes,
            label: `${context.undoLabel} ramp`,
            writer: context,
            setValues: context.setValues,
        });
    };

    context.beginDrag({
        pointerId: event.pointerId,
        captureTarget,
        move: onMove,
        commit: onCommit,
        cancel: () => context.frozen.revertGesture(initialValues),
    });
};

export type NotePropertyLaneGestureHandlers = {
    handleCanvasPointerDown: (event: PointerEvent<HTMLCanvasElement>) => void;
    handleRampDrag: (side: 'left' | 'right', event: PointerEvent<HTMLDivElement>) => void;
};

export const useNotePropertyLaneGesture = (
    options: NotePropertyLaneGestureOptions
): NotePropertyLaneGestureHandlers => {
    const pendingFrozenValuesRef = useRef(new Map<string, number>());
    const context: GestureBaseContext = { ...options, pendingFrozenValuesRef };

    return {
        handleCanvasPointerDown: (event) => onCanvasPointerDown(context, event),
        handleRampDrag: (side, event) => onRampPointerDown(context, side, event),
    };
};
