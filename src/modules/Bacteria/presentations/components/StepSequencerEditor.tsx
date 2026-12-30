/**
 * StepSequencerEditor — step-based modulation sequencer.
 *
 * Visual grid editor for defining step patterns used as modulation sources.
 * Supports variable step counts (1-32) and value drawing.
 */
import { type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { readScreenPointer } from '../helpers/readScreenPointer';
import {
    GRID_CLASS_NAME,
    MARK_CLASS_NAME,
    REFERENCE_CLASS_NAME,
    STRONG_GRID_CLASS_NAME,
} from '../helpers/shapePaint';

import { ShapeEditorFrame } from './ShapeEditorFrame';

type StepSequencerEditorProps = {
    steps: number[];
    numSteps: number;
    onStepsChange: (steps: number[]) => void;
};

/** A bar's share of its step's width; the rest is the gap between bars. */
const BAR_SHARE = 0.84;

function useStepDrawing({ steps: initialSteps, numSteps, onStepsChange }: StepSequencerEditorProps) {
    const resolveSteps = (): number[] =>
        initialSteps.length >= numSteps ? initialSteps : Array.from({ length: numSteps }, () => 0);

    // Content signature of the controlled props. Step values are quantized
    // numbers (never NaN/object), so a join is a faithful content key.
    const controlledSignature = `${numSteps}:${initialSteps.join(',')}`;

    const [steps, setSteps] = useState<number[]>(resolveSteps);
    // Re-sync local edits to the controlled props only when their *content*
    // changes. The live mount passes a fresh `steps={[]}` literal on every
    // parent render, so a prior effect keyed on the array identity re-fired
    // each render and clobbered in-progress edits. Tracking the last-synced
    // content signature and adjusting state during render (React's recommended
    // "reset state on prop change" pattern) re-syncs on real content changes
    // only, with no dependency on the unstable array reference.
    const lastSignatureRef = useRef(controlledSignature);
    if (lastSignatureRef.current !== controlledSignature) {
        lastSignatureRef.current = controlledSignature;
        setSteps(resolveSteps());
    }

    const drawingRef = useRef(false);

    const updateStepFromPointer = (event: PointerEvent<HTMLDivElement>): void => {
        const pointer = readScreenPointer(event);
        if (!pointer) {
            return;
        }

        const stepIdx = Math.floor(pointer.x / (pointer.width / numSteps));
        if (stepIdx < 0 || stepIdx >= numSteps) {
            return;
        }

        // Value: top = 1, center = 0, bottom = -1
        const value = Math.max(-1, Math.min(1, 1 - (pointer.y / pointer.height) * 2));

        const newSteps = [...steps];
        newSteps[stepIdx] = Math.round(value * 20) / 20; // Quantize slightly
        setSteps(newSteps);
    };

    const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
        drawingRef.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        updateStepFromPointer(event);
    };

    const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
        if (!drawingRef.current) {
            return;
        }
        updateStepFromPointer(event);
    };

    const onPointerUp = (): void => {
        if (drawingRef.current) {
            drawingRef.current = false;
            onStepsChange(steps);
        }
    };

    const onPointerCancel = (): void => {
        drawingRef.current = false;
    };

    return { steps, pointer: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel } };
}

/** The bars from the middle line. Their direction says their sign. */
const StepBars = ({ steps, numSteps }: { steps: number[]; numSteps: number }): ReactElement => {
    const slots = Array.from({ length: numSteps }, (_, index) => index);
    const boundaries = slots.slice(1);
    const linesAt = (positions: number[]): string => positions.map((position) => `M${position} 0V100`).join('');

    return (
        <svg viewBox={`0 0 ${numSteps} 100`} preserveAspectRatio="none" width="100%" height="100%">
            <path
                d={linesAt(boundaries.filter((position) => position % 4 !== 0))}
                fill="none"
                vectorEffect="non-scaling-stroke"
                className={GRID_CLASS_NAME}
            />
            <path
                d={linesAt(boundaries.filter((position) => position % 4 === 0))}
                fill="none"
                vectorEffect="non-scaling-stroke"
                className={STRONG_GRID_CLASS_NAME}
            />
            {slots.map((slot) => {
                const value = steps[slot] ?? 0;
                return (
                    <rect
                        key={slot}
                        data-slot="step-bar"
                        x={slot + (1 - BAR_SHARE) / 2}
                        y={50 - Math.max(0, value) * 50}
                        width={BAR_SHARE}
                        height={Math.abs(value) * 50}
                        className={MARK_CLASS_NAME}
                    />
                );
            })}
            <path
                d={`M0 50H${numSteps}`}
                fill="none"
                vectorEffect="non-scaling-stroke"
                strokeDasharray="2 5"
                className={REFERENCE_CLASS_NAME}
            />
        </svg>
    );
};

export const StepSequencerEditor = (props: StepSequencerEditorProps): ReactElement => {
    const { numSteps } = props;
    const { steps, pointer } = useStepDrawing(props);
    const count = numSteps === 1 ? '1 step' : `${numSteps} steps`;

    return (
        <ShapeEditorFrame title="Step pattern" detail={count} pointer={pointer}>
            <svg role="img" aria-label="Step values" className="absolute inset-0 size-full">
                <StepBars steps={steps} numSteps={numSteps} />
            </svg>
        </ShapeEditorFrame>
    );
};
