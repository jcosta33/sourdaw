import { type PointerEvent, useRef } from 'react';

import { clampStepStrength } from './stepStrength';

type StepVelocityDrag = {
    onToggleStep: (padIndex: number, stepIndex: number) => void;
    onSetVelocity: (padIndex: number, stepIndex: number, velocity: number) => void;
};

/** A press toggles a step; with Alt held it starts a drag that sets the step's velocity instead. */
export function useStepVelocityDrag({ onToggleStep, onSetVelocity }: StepVelocityDrag) {
    const dragRef = useRef<{ padIndex: number; stepIndex: number; startY: number } | null>(null);

    function handleStepPointerDown(padIndex: number, stepIndex: number, event: PointerEvent<HTMLDivElement>): void {
        if (event.button !== 0 && event.button !== undefined) {
            return;
        }

        if (event.altKey) {
            dragRef.current = { padIndex, stepIndex, startY: event.clientY };
            event.currentTarget.setPointerCapture(event.pointerId);
            return;
        }

        onToggleStep(padIndex, stepIndex);
    }

    function handlePointerMove(event: PointerEvent<HTMLDivElement>): void {
        if (!dragRef.current) {
            return;
        }

        const delta = dragRef.current.startY - event.clientY;
        const velocity = clampStepStrength(0.5 + delta / 100);
        onSetVelocity(dragRef.current.padIndex, dragRef.current.stepIndex, velocity);
    }

    function handlePointerUp(): void {
        dragRef.current = null;
    }

    return { handleStepPointerDown, handlePointerMove, handlePointerUp };
}
