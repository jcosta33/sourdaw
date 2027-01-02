import {
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    useDebugValue,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';
import {
    EQ_FREQ_NUDGE_RATIO,
    EQ_GAIN_NUDGE_DB,
    type EqScaleRange,
    clampEqFreq,
    clampEqGain,
    eqBandHandleDb,
    eqBandUsesGain,
    eqFreqToX,
    eqGainToY,
    eqXToFreq,
    eqYToGain,
} from '../helpers/proofEqResponseMath';

type EqBand = ProofPatch['eqBands'][number];
type BandField = keyof ProofPatch['eqBands'][number];
type BandParamChange = { bandIndex: number; field: BandField };
type DragValue = { freq: number; gain: number };

type DragState = {
    activePointerId: number | null;
    bandIndex: number | null;
    startBand: EqBand | null;
    dragValue: DragValue | null;
    lockedScale: EqScaleRange | null;
    hasEmittedTransient: boolean;
    gestureOwnerAtStart: string | number | null;
};

type LatestDragInputs = {
    patch: ProofPatch;
    width: number;
    height: number;
    scaleRange: EqScaleRange;
    gestureOwner: number;
    gestureAuthority: GestureAuthority | undefined;
    onPatchChange: (edit: ProofPatchEdit) => void;
    onSelectBand: (bandIndex: number) => void;
    setLockedScale: (scale: EqScaleRange | null) => void;
};

type DragContext = {
    canvasRef: { current: HTMLCanvasElement | null };
    state: DragState;
    latest: LatestDragInputs;
};

export type ProofEqTabDragOptions = {
    patch: ProofPatch;
    width: number;
    height: number;
    scaleRange: EqScaleRange;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
    onSelectBand: (bandIndex: number) => void;
    canvasRef: { current: HTMLCanvasElement | null };
};

export type ProofEqTabDragHandlers = {
    handlePointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handlePointerUp: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handleFocusLoss: () => void;
    handleBandKeyDown: (bandIndex: number, event: ReactKeyboardEvent) => void;
};

const HANDLE_PICK_RADIUS_PX = 16;

function pointerToCanvasPoint(
    canvas: HTMLCanvasElement,
    size: { width: number; height: number },
    point: { x: number; y: number }
): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    let scaleX = 1;
    let scaleY = 1;
    if (rect.width > 0) {
        scaleX = size.width / rect.width;
    }
    if (rect.height > 0) {
        scaleY = size.height / rect.height;
    }
    return { x: (point.x - rect.left) * scaleX, y: (point.y - rect.top) * scaleY };
}

function releasePointerCapture(context: DragContext, pointerId: number | null): void {
    const canvas = context.canvasRef.current;
    if (pointerId === null || canvas === null || typeof canvas.releasePointerCapture !== 'function') {
        return;
    }
    try {
        canvas.releasePointerCapture(pointerId);
    } catch (error) {
        void error;
    }
}

function clearDragState(context: DragContext): void {
    const pointerId = context.state.activePointerId;
    context.state.activePointerId = null;
    context.state.bandIndex = null;
    context.state.startBand = null;
    context.state.dragValue = null;
    context.state.lockedScale = null;
    context.state.hasEmittedTransient = false;
    context.state.gestureOwnerAtStart = null;
    context.latest.setLockedScale(null);
    releasePointerCapture(context, pointerId);
}

function ownsGesture(context: DragContext): boolean {
    const token = context.state.gestureOwnerAtStart;
    const authority = context.latest.gestureAuthority;
    if (authority) {
        return token !== null && authority.isCurrent(token);
    }
    return token !== null && Object.is(token, context.latest.gestureOwner);
}

function replaceBand(patch: ProofPatch, bandIndex: number, update: { freq: number; gain: number | null }): EqBand[] {
    return patch.eqBands.map((band, index) => {
        if (index !== bandIndex) {
            return band;
        }
        const nextBand = { ...band, freq: update.freq };
        if (update.gain !== null) {
            nextBand.gain = update.gain;
        }
        return nextBand;
    });
}

function finalizeEdit(input: {
    context: DragContext;
    bandIndex: number;
    startBand: EqBand;
    dragValue: DragValue;
    hasEmittedTransient: boolean;
}): ProofPatchEdit | null {
    const { context, bandIndex, startBand, dragValue, hasEmittedTransient } = input;
    const usesGain = eqBandUsesGain(startBand.type);
    const changed = startBand.freq !== dragValue.freq || (usesGain && startBand.gain !== dragValue.gain);
    if (!changed && !hasEmittedTransient) {
        return null;
    }
    const value = replaceBand(context.latest.patch, bandIndex, {
        freq: dragValue.freq,
        gain: usesGain ? dragValue.gain : null,
    });
    const changedParams: BandParamChange[] = [{ bandIndex, field: 'freq' }];
    if (usesGain) {
        changedParams.push({ bandIndex, field: 'gain' });
    }
    return { key: 'eqBands', value, changedParams, isTransient: false };
}

function finalizeDrag(context: DragContext, pointerId?: number): boolean {
    if (context.state.activePointerId === null) {
        return false;
    }
    if (pointerId !== undefined && context.state.activePointerId !== pointerId) {
        return false;
    }

    const { bandIndex, startBand, dragValue, hasEmittedTransient } = context.state;
    const ownsCurrentGesture = ownsGesture(context);
    clearDragState(context);

    if (ownsCurrentGesture && bandIndex !== null && startBand !== null && dragValue !== null) {
        const edit = finalizeEdit({ context, bandIndex, startBand, dragValue, hasEmittedTransient });
        if (edit !== null) {
            context.latest.onPatchChange(edit);
        }
    }
    return true;
}

function findBandIndexAt(input: {
    patch: ProofPatch;
    width: number;
    height: number;
    fullRange: number;
    point: { x: number; y: number };
}): number | null {
    const { patch, width, height, fullRange, point } = input;
    let closestIdx: number | null = null;
    let closestDist = HANDLE_PICK_RADIUS_PX;

    for (const [b, band] of patch.eqBands.entries()) {
        const bx = eqFreqToX(band.freq, width);
        const by = eqGainToY(eqBandHandleDb(band), height, fullRange);
        const dist = Math.hypot(point.x - bx, point.y - by);
        if (dist < closestDist) {
            closestDist = dist;
            closestIdx = b;
        }
    }
    return closestIdx;
}

function beginDrag(context: DragContext, event: ReactPointerEvent<HTMLCanvasElement>): void {
    const { state, latest } = context;
    if (state.activePointerId !== null || event.button !== 0) {
        return;
    }
    const canvas = context.canvasRef.current;
    if (canvas === null) {
        return;
    }
    const point = pointerToCanvasPoint(
        canvas,
        { width: latest.width, height: latest.height },
        { x: event.clientX, y: event.clientY }
    );
    const activeScale = state.lockedScale ?? latest.scaleRange;
    const bandIndex = findBandIndexAt({
        patch: latest.patch,
        width: latest.width,
        height: latest.height,
        fullRange: activeScale.full,
        point,
    });
    if (bandIndex === null) {
        return;
    }

    latest.onSelectBand(bandIndex);
    const gestureToken = latest.gestureAuthority?.acquire(() => finalizeDrag(context)) ?? latest.gestureOwner;
    canvas.setPointerCapture(event.pointerId);
    state.activePointerId = event.pointerId;
    state.bandIndex = bandIndex;
    const startBand = latest.patch.eqBands[bandIndex] ?? null;
    state.startBand = startBand;
    if (startBand === null) {
        clearDragState(context);
        return;
    }
    state.dragValue = { freq: startBand.freq, gain: startBand.gain };
    state.lockedScale = activeScale;
    state.hasEmittedTransient = false;
    state.gestureOwnerAtStart = gestureToken;
    latest.setLockedScale(activeScale);
}

type DragStep = { edit: ProofPatchEdit; value: DragValue };

function computeDragStep(context: DragContext, point: { x: number; y: number }): DragStep | null {
    const { state, latest } = context;
    const bandIndex = state.bandIndex;
    const startBand = state.startBand;
    const dragValue = state.dragValue;
    if (bandIndex === null || startBand === null || dragValue === null) {
        return null;
    }
    if (latest.patch.eqBands[bandIndex] === undefined) {
        return null;
    }

    const newFreq = clampEqFreq(eqXToFreq(point.x, latest.width));
    if (!eqBandUsesGain(startBand.type)) {
        if (dragValue.freq === newFreq) {
            return null;
        }
        const value = replaceBand(latest.patch, bandIndex, { freq: newFreq, gain: null });
        return {
            edit: {
                key: 'eqBands',
                value,
                changedParams: [{ bandIndex, field: 'freq' }],
                isTransient: true,
            },
            value: { ...dragValue, freq: newFreq },
        };
    }

    const lockedFull = (state.lockedScale ?? latest.scaleRange).full;
    const newGain = clampEqGain(eqYToGain(point.y, latest.height, lockedFull));
    if (dragValue.freq === newFreq && dragValue.gain === newGain) {
        return null;
    }
    const value = replaceBand(latest.patch, bandIndex, { freq: newFreq, gain: newGain });
    return {
        edit: {
            key: 'eqBands',
            value,
            changedParams: [
                { bandIndex, field: 'freq' },
                { bandIndex, field: 'gain' },
            ],
            isTransient: true,
        },
        value: { freq: newFreq, gain: newGain },
    };
}

function moveDrag(context: DragContext, event: ReactPointerEvent<HTMLCanvasElement>): void {
    const { state, latest } = context;
    if (state.bandIndex === null || state.activePointerId !== event.pointerId) {
        return;
    }
    if (!ownsGesture(context)) {
        clearDragState(context);
        return;
    }
    const canvas = context.canvasRef.current;
    if (canvas === null) {
        return;
    }
    const point = pointerToCanvasPoint(
        canvas,
        { width: latest.width, height: latest.height },
        { x: event.clientX, y: event.clientY }
    );
    const step = computeDragStep(context, point);
    if (step === null) {
        return;
    }
    state.dragValue = step.value;
    state.hasEmittedTransient = true;
    latest.onPatchChange(step.edit);
}

function commitBandNudge(context: DragContext, bandIndex: number, nextFreq: number, nextGain: number): void {
    const band = context.latest.patch.eqBands[bandIndex];
    if (band === undefined) {
        return;
    }
    const usesGain = eqBandUsesGain(band.type);
    const freqChanged = nextFreq !== band.freq;
    const gainChanged = usesGain && nextGain !== band.gain;
    if (!freqChanged && !gainChanged) {
        return;
    }
    const value = replaceBand(context.latest.patch, bandIndex, {
        freq: nextFreq,
        gain: usesGain ? nextGain : null,
    });
    const changedParams: BandParamChange[] = [];
    if (freqChanged) {
        changedParams.push({ bandIndex, field: 'freq' });
    }
    if (gainChanged) {
        changedParams.push({ bandIndex, field: 'gain' });
    }
    context.latest.onPatchChange({ key: 'eqBands', value, changedParams, isTransient: false });
}

function handleBandKeyDown(context: DragContext, bandIndex: number, event: ReactKeyboardEvent): void {
    const band = context.latest.patch.eqBands[bandIndex];
    if (band === undefined) {
        return;
    }
    const usesGain = eqBandUsesGain(band.type);
    let nextFreq = band.freq;
    let nextGain = band.gain;
    switch (event.key) {
        case 'ArrowLeft':
            nextFreq = clampEqFreq(band.freq / EQ_FREQ_NUDGE_RATIO);
            break;
        case 'ArrowRight':
            nextFreq = clampEqFreq(band.freq * EQ_FREQ_NUDGE_RATIO);
            break;
        case 'ArrowDown':
            if (usesGain) {
                nextGain = clampEqGain(band.gain - EQ_GAIN_NUDGE_DB);
            }
            break;
        case 'ArrowUp':
            if (usesGain) {
                nextGain = clampEqGain(band.gain + EQ_GAIN_NUDGE_DB);
            }
            break;
        default:
            return;
    }
    event.preventDefault();
    context.latest.onSelectBand(bandIndex);
    commitBandNudge(context, bandIndex, nextFreq, nextGain);
}

function createDragContext(
    options: ProofEqTabDragOptions,
    setLockedScale: (scale: EqScaleRange | null) => void
): DragContext {
    return {
        canvasRef: options.canvasRef,
        state: {
            activePointerId: null,
            bandIndex: null,
            startBand: null,
            dragValue: null,
            lockedScale: null,
            hasEmittedTransient: false,
            gestureOwnerAtStart: null,
        },
        latest: {
            patch: options.patch,
            width: options.width,
            height: options.height,
            scaleRange: options.scaleRange,
            gestureOwner: options.gestureOwner,
            gestureAuthority: options.gestureAuthority,
            onPatchChange: options.onPatchChange,
            onSelectBand: options.onSelectBand,
            setLockedScale,
        },
    };
}

function useDragHandlers(contextRef: { current: DragContext | null }): ProofEqTabDragHandlers {
    const handlers: ProofEqTabDragHandlers = {
        handlePointerDown: (event) => {
            if (contextRef.current !== null) {
                beginDrag(contextRef.current, event);
            }
        },
        handlePointerMove: (event) => {
            if (contextRef.current !== null) {
                moveDrag(contextRef.current, event);
            }
        },
        handlePointerUp: (event) => {
            if (contextRef.current !== null) {
                finalizeDrag(contextRef.current, event.pointerId);
            }
        },
        handleFocusLoss: () => {
            if (contextRef.current !== null) {
                finalizeDrag(contextRef.current);
            }
        },
        handleBandKeyDown: (bandIndex, event) => {
            if (contextRef.current !== null) {
                handleBandKeyDown(contextRef.current, bandIndex, event);
            }
        },
    };
    useDebugValue(handlers);
    return handlers;
}

export function useProofEqTabDrag(options: ProofEqTabDragOptions): {
    handlers: ProofEqTabDragHandlers;
    activeScale: EqScaleRange;
} {
    const [lockedScale, setLockedScale] = useState<EqScaleRange | null>(null);
    const contextRef = useRef<DragContext | null>(null);

    useLayoutEffect(() => {
        let context = contextRef.current;
        if (context === null) {
            context = createDragContext(options, setLockedScale);
            contextRef.current = context;
        }
        context.canvasRef = options.canvasRef;
        context.latest.patch = options.patch;
        context.latest.width = options.width;
        context.latest.height = options.height;
        context.latest.scaleRange = options.scaleRange;
        context.latest.gestureOwner = options.gestureOwner;
        context.latest.gestureAuthority = options.gestureAuthority;
        context.latest.onPatchChange = options.onPatchChange;
        context.latest.onSelectBand = options.onSelectBand;
        context.latest.setLockedScale = setLockedScale;

        if (
            context.state.activePointerId !== null &&
            context.state.gestureOwnerAtStart !== null &&
            !Object.is(context.state.gestureOwnerAtStart, options.gestureOwner)
        ) {
            clearDragState(context);
        }
    }, [options]);

    useEffect(() => {
        return () => {
            if (contextRef.current !== null) {
                finalizeDrag(contextRef.current);
            }
        };
    }, []);

    useEffect(() => {
        const handleWindowBlur = (): void => {
            if (contextRef.current !== null) {
                finalizeDrag(contextRef.current);
            }
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden' && contextRef.current !== null) {
                finalizeDrag(contextRef.current);
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return {
        handlers: useDragHandlers(contextRef),
        activeScale: lockedScale ?? options.scaleRange,
    };
}
