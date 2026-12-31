import { type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

import { type Step } from '../../models/ToasterKit';

import { clampStepStrength } from './stepStrength';
import { type StepCardAnchor } from './useStepCardPlacement';

type StepCellInputTarget = {
    padIndex: number;
    stepIndex: number;
    step: Step;
    onPointerDown: (
        padIndex: number,
        stepIndex: number,
        startVelocity: number,
        event: PointerEvent<HTMLDivElement>
    ) => void;
    onToggle: (padIndex: number, stepIndex: number) => void;
    onSetVelocity: (padIndex: number, stepIndex: number, velocity: number) => void;
    onOpenMenu: (padIndex: number, stepIndex: number, anchor: StepCardAnchor) => void;
};

const STRENGTH_KEY_STEP = 0.05;

function isStrengthKey(event: KeyboardEvent): boolean {
    const isArrow = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    // With Cmd or Ctrl held as well it is a chord for the app or the system.
    return isArrow && event.altKey && !event.ctrlKey && !event.metaKey;
}

/** One key press further, within what Alt-drag reaches. */
function nudgeStrength(velocity: number, key: string): number {
    const change = key === 'ArrowUp' ? STRENGTH_KEY_STEP : -STRENGTH_KEY_STEP;
    const next = Math.round((velocity + change) * 10_000) / 10_000;
    return clampStepStrength(next);
}

/** What the pointer and the keyboard do on one step cell. */
export function getStepCellInput(target: StepCellInputTarget) {
    const { padIndex, stepIndex, step, onToggle, onSetVelocity, onOpenMenu } = target;

    function setStrength(key: string): void {
        const velocity = nudgeStrength(step.velocity, key);
        if (step.active && velocity !== step.velocity) {
            onSetVelocity(padIndex, stepIndex, velocity);
        }
    }

    return {
        onPointerDown: (event: PointerEvent<HTMLDivElement>) =>
            target.onPointerDown(padIndex, stepIndex, step.velocity, event),
        onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
            event.preventDefault();
            // Closing the card gives the focus back to whatever held it, which should be this step.
            event.currentTarget.focus({ preventScroll: true });
            onOpenMenu(padIndex, stepIndex, { x: event.clientX, top: event.clientY, bottom: event.clientY });
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                // A key still held after it chose something in the card would switch the step over and over.
                if (!event.repeat) {
                    onToggle(padIndex, stepIndex);
                }
            } else if (isStrengthKey(event)) {
                event.preventDefault();
                setStrength(event.key);
            } else if (
                ((event.key === 'l' || event.key === 'L') &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.shiftKey) ||
                event.key === 'ContextMenu'
            ) {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                onOpenMenu(padIndex, stepIndex, { x: rect.left, top: rect.top, bottom: rect.bottom });
            }
        },
    };
}
