import { type PointerEvent, type RefObject, useRef } from 'react';

import { refuseNoteEditOnFrozenTrack } from '../../../helpers/refuseNoteEditOnFrozenTrack';
import { type LanePointerPosition, type LaneDragSession } from '../../../hooks/useLaneDragSession';
import { hitNoteAtX } from '../../../renderers/notePropertyLane/notePropertyLaneRenderer';

import {
    type GestureStartValues,
    type LaneNoteEntry,
    type MidiNote,
    type PianoRollTakeNotes,
    baseGapOwnerOf,
    captureInitialValues,
    collectUndoChanges,
    frozenOwnerOf,
    pushGestureUndo,
    rampAnchors,
    replayChanges,
    valueFromLaneY,
    writeValueRamp,
} from './notePropertyLaneModel';

export type NotePropertyLaneGestureOptions = {
    clipId: string | null;
    canvasRef: RefObject<HTMLCanvasElement | null>;
    containerRef: RefObject<HTMLDivElement | null>;
    scrollRef: RefObject<HTMLElement | null>;
    laneNotes: LaneNoteEntry[];
    selectedEntries: LaneNoteEntry[];
    sortedSelected: LaneNoteEntry[];
    beatWidth: number;
    hasActiveDrag: () => boolean;
    beginDrag: (session: LaneDragSession) => void;
    getValue: (note: MidiNote) => number;
    setValue: (clipId: string, noteId: string, value: number) => void;
    setValues?: (clipId: string, updates: { noteId: string; velocity: number }[]) => void;
    undoLabel: string;
    takeProjections?: ReadonlyMap<string, PianoRollTakeNotes>;
    setFrozenValue?: (viewId: string, value: number) => void;
};

type FrozenValueWriter = {
    storedId: (viewId: string) => string;
    writeValue: (ownerClipId: string, viewId: string, value: number) => void;
    commitFrozenValues: () => void;
    revertGesture: (initialValues: GestureStartValues) => void;
};

type FrozenValueInput = {
    pendingFrozenValuesRef: RefObject<Map<string, number>>;
    takeProjections: ReadonlyMap<string, PianoRollTakeNotes> | undefined;
    setFrozenValue: ((viewId: string, value: number) => void) | undefined;
    setValue: (clipId: string, noteId: string, value: number) => void;
    getValue: (note: MidiNote) => number;
};

const createFrozenValueWriter = ({
    pendingFrozenValuesRef,
    takeProjections,
    setFrozenValue,
    setValue,
    getValue,
}: FrozenValueInput): FrozenValueWriter => {
    const frozenOwner = (viewId: string) => frozenOwnerOf(takeProjections, viewId);
    const baseGapOwner = (viewId: string) => baseGapOwnerOf(takeProjections, viewId);
    const storedId = (viewId: string): string => baseGapOwner(viewId)?.row.id ?? viewId;
    const writeValue = (ownerClipId: string, viewId: string, value: number): void => {
        if (frozenOwner(viewId)) {
            pendingFrozenValuesRef.current.set(viewId, value);
        } else {
            setValue(ownerClipId, storedId(viewId), value);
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
     * Abandon a gesture without an undo entry. Frozen-take values were only buffered, so dropping
     * the buffer reverts them; every stored value the gesture changed, the press's own write
     * included, goes back to what it held at the press through the same setter its undo uses.
     */
    const revertGesture = (initialValues: GestureStartValues): void => {
        pendingFrozenValuesRef.current.clear();
        replayChanges(collectUndoChanges(initialValues, getValue), 'oldVal', setValue);
    };
    return { storedId, writeValue, commitFrozenValues, revertGesture };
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
        setValue: context.setValue,
        getValue: context.getValue,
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
    const initialValues = captureInitialValues(context.sortedSelected, context.getValue, context.frozen.storedId);
    const startVal = initialValues.get(firstNote.id)?.value ?? context.getValue(firstNote);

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
        const changes = collectUndoChanges(initialValues, context.getValue);
        pushGestureUndo({
            changes,
            label: `${context.undoLabel} ramp`,
            setValue: context.setValue,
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
    const origValues = captureInitialValues(context.laneNotes, context.getValue, context.frozen.storedId);

    const onMove = (position: LanePointerPosition): void => {
        const point = toLanePoint(context, position.clientX, position.clientY);
        // Paint the note currently under the cursor (horizontal movement)
        const entryAtX = hitNoteAtX(context.laneNotes, point.x, context.beatWidth);
        if (entryAtX) {
            context.frozen.writeValue(entryAtX.clipId, entryAtX.note.id, valueFromLaneY(point.y, height));
        }
    };

    const onCommit = (): void => {
        context.frozen.commitFrozenValues();
        const changes = collectUndoChanges(origValues, context.getValue);
        pushGestureUndo({ changes, label: context.undoLabel, setValue: context.setValue });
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
    const hitNote = hitNoteAtX(
        context.laneNotes,
        toLanePoint(context, event.clientX, event.clientY).x,
        context.beatWidth
    );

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
    const initialValues = captureInitialValues(context.sortedSelected, context.getValue, context.frozen.storedId);
    const captureTarget = event.currentTarget;

    const onMove = (position: LanePointerPosition): void => {
        const newVal = valueFromLaneY(toLanePoint(context, position.clientX, position.clientY).y, h);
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
    };

    const onCommit = (): void => {
        context.frozen.commitFrozenValues();
        const changes = collectUndoChanges(initialValues, context.getValue);
        pushGestureUndo({
            changes,
            label: `${context.undoLabel} ramp`,
            setValue: context.setValue,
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
