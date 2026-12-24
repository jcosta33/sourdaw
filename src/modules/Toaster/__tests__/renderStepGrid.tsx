import { type KeyboardEvent } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';

import { createDefaultPad, createDefaultPattern, type Step, type ToasterKit } from '../models/ToasterKit';
import { StepSequencer } from '../presentations/components/StepSequencer';

type StepGridSetup = {
    /** What is set on step 5 of the one row. */
    step?: Partial<Step>;
    modalVoicing?: ToasterKit['modalVoicing'];
    onAncestorKeyDown?: (event: KeyboardEvent) => void;
    /** Bars of sixteen steps; the row is one bar unless said. */
    bars?: number;
};

/** One pad's row of steps with every step setting wired to a spy. */
export function renderStepGrid({ step, modalVoicing, onAncestorKeyDown, bars = 1 }: StepGridSetup = {}) {
    const writes = {
        onToggleStep: vi.fn(),
        onSetVelocity: vi.fn(),
        onSetSoundLock: vi.fn(),
        onSetRetrigger: vi.fn(),
        onSetCondition: vi.fn(),
        onSetProbability: vi.fn(),
        onSetMicroTiming: vi.fn(),
    };

    const pattern = createDefaultPattern(1);
    const steps = pattern.tracks[0]?.steps;
    const seeded = steps?.[4];
    if (!steps || !seeded) {
        throw new Error('Expected a default pattern of one row');
    }
    steps[4] = { ...seeded, ...step };
    pattern.bars = bars;
    for (let bar = 1; bar < bars; bar++) {
        steps.push(...(createDefaultPattern(1).tracks[0]?.steps ?? []));
    }

    render(
        <div role="presentation" onKeyDown={onAncestorKeyDown}>
            <StepSequencer
                pattern={pattern}
                pads={[createDefaultPad(0)]}
                modalVoicing={modalVoicing}
                currentStep={0}
                isPlaying={false}
                {...writes}
            />
        </div>
    );

    return { writes, cell: screen.getByTestId('toaster-step-0-4') };
}

export function openCardByKeyboard(cell: HTMLElement): HTMLElement {
    cell.focus();
    fireEvent.keyDown(cell, { key: 'l' });
    return screen.getByRole('menu', { name: 'Step Settings' });
}

export function getChoice(group: string, choice: string): HTMLElement {
    const row = screen.getByRole('group', { name: group });
    const found = Array.from(row.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find(
        (item) => item.textContent === choice
    );
    if (!found) {
        throw new Error(`No choice "${choice}" in "${group}"`);
    }
    return found;
}
