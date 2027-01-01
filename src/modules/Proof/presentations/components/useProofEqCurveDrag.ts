import {
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    useDebugValue,
    useEffect,
    useLayoutEffect,
    useRef,
} from 'react';

import { type GestureAuthority } from '#/components/daw/RotaryKnob';

import { type ProofPatch, type ProofPatchEdit } from '../../models/ProofPatch';

import {
    FREQ_NUDGE_RATIO,
    GAIN_NUDGE_DB,
    bandDotDb,
    bandUsesGain,
    clampBandFrequency,
    clampFreq,
    clampGain,
    freqToX,
    gainToY,
    pointerToCanvasPoint,
    xToFreq,
    yToGain,
} from './proofEqCurveMath';

type EqBand = ProofPatch['eqBands'][number];
type BandField = keyof ProofPatch['eqBands'][number];
type BandParamChange = { bandIndex: number; field: BandField };
type DragValue = { freq: number; gain: number };

type DragState = {
    activePointerId: number | null;
    bandIndex: number | null;
    startBand: EqBand | null;
    dragValue: DragValue | null;
    hasEmittedTransient: boolean;
    gestureOwnerAtStart: string | number | null;
};

type LatestDragInputs = {
    patch: ProofPatch;
    width: number;
    height: number;
    gestureOwner: number;
    gestureAuthority: GestureAuthority | undefined;
    onPatchChange: (edit: ProofPatchEdit) => void;
};

type DragContext = {
    canvasRef: { current: HTMLCanvasElement | null };
    state: DragState;
    latest: LatestDragInputs;
};

export type ProofEqCurveDragOptions = {
    patch: ProofPatch;
    width: number;
    height: number;
    gestureOwner: number;
    gestureAuthority?: GestureAuthority;
    onPatchChange: (edit: ProofPatchEdit) => void;
    canvasRef: { current: HTMLCanvasElement | null };
};

export type ProofEqCurveDragHandlers = {
    handlePointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handlePointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handlePointerUp: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
    handleFocusLoss: () => void;
    handleBandKeyDown: (bandIndex: number, event: ReactKeyboardEvent) => void;
};

function releasePointerCapture(context: DragContext, pointerId: number | null): void {
    const canvas = context.canvasRef.current;
    if (pointerId === null || canvas === null || typeof canvas.releasePointerCapture !== 'function') {
        return;
    }
    try {
        canvas.releasePointerCapture(pointerId);
    } catch (error) {
        // The browser may have already released capture before this finalizer runs.
        void error;
    }
}

function clearDragState(context: DragContext): void {
    const pointerId = context.state.activePointerId;
    context.state.activePointerId = null;
    context.state.bandIndex = null;
    context.state.startBand = null;
    context.state.dragValue = null;
    context.state.hasEmittedTransient = false;
    context.state.gestureOwnerAtStart = null;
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
    const usesGain = bandUsesGain(startBand.type);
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

function findBandIndexAt(
    patch: ProofPatch,
    width: number,
    height: number,
    point: { x: number; y: number }
): number | null {
    let closestIdx: number | null = null;
    let closestDist = 15; // max pick distance
    for (const [b, band] of patch.eqBands.entries()) {
        const bx = freqToX(band.freq, width);
        const by = gainToY(bandDotDb(band), height);
        const dist = Math.sqrt((point.x - bx) ** 2 + (point.y - by) ** 2);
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
    const bandIndex = findBandIndexAt(latest.patch, latest.width, latest.height, point);
    if (bandIndex === null) {
        return;
    }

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
    state.hasEmittedTransient = false;
    state.gestureOwnerAtStart = gestureToken;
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

    const newFreq = clampBandFrequency(xToFreq(point.x, latest.width));
    // HP/LP cutoff bands have no gain axis: the engine ignores `gain` for them,
    // so vertical drag must not write it. Only frequency changes for those bands.
    if (!bandUsesGain(startBand.type)) {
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

    const newGain = clampGain(yToGain(point.y, latest.height));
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

function endDrag(context: DragContext, event: ReactPointerEvent<HTMLCanvasElement>): void {
    finalizeDrag(context, event.pointerId);
}

function commitBandNudge(context: DragContext, bandIndex: number, nextFreq: number, nextGain: number): void {
    const band = context.latest.patch.eqBands[bandIndex];
    if (band === undefined) {
        return;
    }
    const usesGain = bandUsesGain(band.type);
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
    const usesGain = bandUsesGain(band.type);
    let nextFreq = band.freq;
    let nextGain = band.gain;
    switch (event.key) {
        case 'ArrowLeft':
            nextFreq = clampFreq(band.freq / FREQ_NUDGE_RATIO);
            break;
        case 'ArrowRight':
            nextFreq = clampFreq(band.freq * FREQ_NUDGE_RATIO);
            break;
        case 'ArrowDown':
            if (!usesGain) {
                return;
            }
            nextGain = clampGain(band.gain - GAIN_NUDGE_DB);
            break;
        case 'ArrowUp':
            if (!usesGain) {
                return;
            }
            nextGain = clampGain(band.gain + GAIN_NUDGE_DB);
            break;
        default:
            return;
    }
    event.preventDefault();
    commitBandNudge(context, bandIndex, nextFreq, nextGain);
}

function createDragContext(options: ProofEqCurveDragOptions): DragContext {
    return {
        canvasRef: options.canvasRef,
        state: {
            activePointerId: null,
            bandIndex: null,
            startBand: null,
            dragValue: null,
            hasEmittedTransient: false,
            gestureOwnerAtStart: null,
        },
        latest: {
            patch: options.patch,
            width: options.width,
            height: options.height,
            gestureOwner: options.gestureOwner,
            gestureAuthority: options.gestureAuthority,
            onPatchChange: options.onPatchChange,
        },
    };
}

function useDragHandlers(contextRef: { current: DragContext | null }): ProofEqCurveDragHandlers {
    const handlers: ProofEqCurveDragHandlers = {
        handlePointerDown: (event) => {
            const context = contextRef.current;
            if (context !== null) {
                beginDrag(context, event);
            }
        },
        handlePointerMove: (event) => {
            const context = contextRef.current;
            if (context !== null) {
                moveDrag(context, event);
            }
        },
        handlePointerUp: (event) => {
            const context = contextRef.current;
            if (context !== null) {
                endDrag(context, event);
            }
        },
        handleFocusLoss: () => {
            const context = contextRef.current;
            if (context !== null) {
                finalizeDrag(context);
            }
        },
        handleBandKeyDown: (bandIndex, event) => {
            const context = contextRef.current;
            if (context !== null) {
                handleBandKeyDown(context, bandIndex, event);
            }
        },
    };
    useDebugValue(handlers);
    return handlers;
}

export function useProofEqCurveDrag(options: ProofEqCurveDragOptions): ProofEqCurveDragHandlers {
    const contextRef = useRef<DragContext | null>(null);

    useLayoutEffect(() => {
        let context = contextRef.current;
        if (context === null) {
            context = createDragContext(options);
            contextRef.current = context;
        }
        context.canvasRef = options.canvasRef;
        context.latest.patch = options.patch;
        context.latest.width = options.width;
        context.latest.height = options.height;
        context.latest.gestureOwner = options.gestureOwner;
        context.latest.gestureAuthority = options.gestureAuthority;
        context.latest.onPatchChange = options.onPatchChange;

        if (
            context.state.activePointerId !== null &&
            context.state.gestureOwnerAtStart !== null &&
            !Object.is(context.state.gestureOwnerAtStart, options.gestureOwner)
        ) {
            clearDragState(context);
        }
    });

    useEffect(() => {
        return () => {
            const context = contextRef.current;
            if (context !== null) {
                finalizeDrag(context);
            }
        };
    }, []);

    useEffect(() => {
        const handleWindowBlur = (): void => {
            const context = contextRef.current;
            if (context !== null) {
                finalizeDrag(context);
            }
        };
        const handleVisibilityChange = (): void => {
            if (document.visibilityState === 'hidden') {
                const context = contextRef.current;
                if (context !== null) {
                    finalizeDrag(context);
                }
            }
        };

        window.addEventListener('blur', handleWindowBlur);
        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => {
            window.removeEventListener('blur', handleWindowBlur);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    return useDragHandlers(contextRef);
}
