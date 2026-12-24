import { type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

type StepCellInputTarget = {
    padIndex: number;
    stepIndex: number;
    onPointerDown: (padIndex: number, stepIndex: number, event: PointerEvent<HTMLDivElement>) => void;
    onToggle: (padIndex: number, stepIndex: number) => void;
    onOpenMenu: (padIndex: number, stepIndex: number, x: number, y: number) => void;
};

/** What the pointer and the keyboard do on one step cell. */
export function getStepCellInput({ padIndex, stepIndex, onPointerDown, onToggle, onOpenMenu }: StepCellInputTarget) {
    return {
        onPointerDown: (event: PointerEvent<HTMLDivElement>) => onPointerDown(padIndex, stepIndex, event),
        onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
            event.preventDefault();
            onOpenMenu(padIndex, stepIndex, event.clientX, event.clientY);
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onToggle(padIndex, stepIndex);
            } else if (event.key === 'l' || event.key === 'L' || event.key === 'ContextMenu') {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                onOpenMenu(padIndex, stepIndex, rect.left, rect.bottom);
            }
        },
    };
}
