import { type KeyboardEvent, type ReactElement } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { vi } from 'vitest';

import { createDefaultPad, createDefaultPattern, type Pattern, type Step, type ToasterKit } from '../models/ToasterKit';
import { StepSequencer } from '../presentations/components/StepSequencer';
import { type StepSettingWrites } from '../presentations/components/StepSettingsCard';

/** What the grid is given, which a case may change while it is shown. */
type StepGridContent = {
    /** What is set on step 5 of the first row. */
    step?: Partial<Step>;
    modalVoicing?: ToasterKit['modalVoicing'];
    /** Bars of the pattern; one unless said. */
    bars?: number;
    stepsPerBar?: number;
    pads?: number;
    /** Which of the kit's patterns is shown. */
    patternId?: string;
    /** The playing step; nothing plays unless said. */
    currentStep?: number;
};

type StepGridSetup = StepGridContent & {
    onAncestorKeyDown?: (event: KeyboardEvent) => void;
    /** Settings the grid is given nothing to write with. */
    unwritable?: (keyof StepSettingWrites)[];
};

function buildPattern({ step, bars = 1, stepsPerBar = 16, pads = 1, patternId = 'A1' }: StepGridContent): Pattern {
    const pattern = createDefaultPattern(pads);
    const blankSteps = () => createDefaultPattern(1).tracks[0]?.steps ?? [];

    for (const track of pattern.tracks) {
        while (track.steps.length < bars * stepsPerBar) {
            track.steps.push(...blankSteps());
        }
    }
    const steps = pattern.tracks[0]?.steps;
    const seeded = steps?.[4];
    if (!steps || !seeded) {
        throw new Error('Expected a default pattern with a first row');
    }
    steps[4] = { ...seeded, ...step };

    return { ...pattern, id: patternId, bars, stepsPerBar };
}

/** Rows of steps with every step setting wired to a spy. */
export function renderStepGrid({ onAncestorKeyDown, unwritable = [], ...content }: StepGridSetup = {}) {
    const writes = {
        onToggleStep: vi.fn(),
        onSetVelocity: vi.fn(),
        onSetSoundLock: vi.fn(),
        onSetRetrigger: vi.fn(),
        onSetCondition: vi.fn(),
        onSetProbability: vi.fn(),
        onSetMicroTiming: vi.fn(),
    };
    const withheld = Object.fromEntries(unwritable.map((setting) => [setting, undefined]));

    const grid = (shown: StepGridContent): ReactElement => (
        <div role="presentation" onKeyDown={onAncestorKeyDown}>
            <StepSequencer
                pattern={buildPattern(shown)}
                pads={Array.from({ length: shown.pads ?? 1 }, (_, index) => createDefaultPad(index))}
                modalVoicing={shown.modalVoicing}
                currentStep={shown.currentStep ?? 0}
                isPlaying={shown.currentStep !== undefined}
                {...writes}
                {...withheld}
            />
        </div>
    );
    const view = render(grid(content));

    return {
        writes,
        cell: screen.getByTestId('toaster-step-0-4'),
        /** Shows the grid again with something changed under whatever is open. */
        change: (next: StepGridContent) => view.rerender(grid({ ...content, ...next })),
    };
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
