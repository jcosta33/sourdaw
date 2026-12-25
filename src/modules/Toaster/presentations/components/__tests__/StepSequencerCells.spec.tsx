import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type PadState, type Pattern, type Step } from '../../../models/ToasterKit';
import { StepSequencer } from '../StepSequencer';

function makePad(index: number): PadState {
    return {
        id: index,
        name: `Pad ${index}`,
        color: '#9d3c38',
        engineType: 'kick-808',
        chokeGroup: 0,
        midiNote: 36 + index,
        volume: 0.8,
        pan: 0,
        muted: false,
        soloed: false,
        tune: 0,
        decay: 0.5,
        tone: 0.5,
        drive: 0,
        filterCutoff: 20000,
        filterResonance: 1,
        sendReverb: 0,
        sendDelay: 0,
        engineParams: {},
    };
}

const offStep: Step = {
    active: false,
    velocity: 0.8,
    probability: 1,
    microTiming: 0,
    retriggerCount: 0,
    condition: 'always',
    paramLocks: {},
};

/** Two rows of eight; the first row's steps 1 and 3 are on, the first with every mark. */
function makePattern(): Pattern {
    const tracks = [0, 1].map((padIndex) => ({
        padIndex,
        steps: Array.from({ length: 8 }, (): Step => structuredClone(offStep)),
    }));
    tracks[0]!.steps[0] = {
        ...offStep,
        active: true,
        velocity: 0.25,
        probability: 0.5,
        retriggerCount: 1,
        condition: 'fill',
        soundLock: 'snare-808',
    };
    tracks[0]!.steps[2] = { ...offStep, active: true, velocity: 1 };
    return { id: 'p', name: 'A', stepsPerBar: 8, bars: 1, tracks };
}

type Props = Partial<Parameters<typeof StepSequencer>[0]>;

function sequencer(props: Props = {}) {
    return (
        <StepSequencer
            pattern={makePattern()}
            pads={[makePad(0), makePad(1)]}
            currentStep={0}
            isPlaying={false}
            onToggleStep={() => undefined}
            onSetVelocity={() => undefined}
            {...props}
        />
    );
}

function cell(padIndex: number, stepIndex: number): HTMLElement {
    return screen.getByTestId(`toaster-step-${padIndex}-${stepIndex}`);
}

function rowName(name: string): HTMLElement {
    return screen.getByText(name, { selector: '[data-row-name]' });
}

afterEach(cleanup);

describe('StepSequencer cells', () => {
    it("hands each step that is on its velocity, for the cell's own fill", () => {
        render(sequencer());

        expect(cell(0, 0).style.getPropertyValue('--pad-step-strength')).toBe('0.25');
        expect(cell(0, 2).style.getPropertyValue('--pad-step-strength')).toBe('1');
        expect(cell(0, 1).getAttribute('style')).toBeNull();
    });

    it('draws nothing inside a plain hit, and one element for each mark', () => {
        render(sequencer());

        expect(cell(0, 2).children).toHaveLength(0);
        expect(cell(0, 0).children).toHaveLength(4);
        expect(cell(0, 0)).toHaveTextContent('snarefill2×');
        expect(cell(0, 0).querySelector('[data-step-probability]')).not.toBeNull();
    });

    it('moves the playing column by attributes on the two columns alone', () => {
        const { container, rerender } = render(sequencer({ isPlaying: true, currentStep: 0 }));
        const observer = new MutationObserver(() => undefined);
        observer.observe(container, { subtree: true, childList: true, attributes: true, characterData: true });

        rerender(sequencer({ isPlaying: true, currentStep: 1 }));
        const changes = observer
            .takeRecords()
            .map(
                (record) =>
                    `${String((record.target as Element).getAttribute('data-testid'))} ${String(record.attributeName)}`
            );
        observer.disconnect();

        expect(changes.sort()).toEqual(
            [
                'toaster-ruler-step-0 aria-current',
                'toaster-ruler-step-0 data-current',
                'toaster-ruler-step-1 aria-current',
                'toaster-ruler-step-1 data-current',
                'toaster-step-0-0 data-current',
                'toaster-step-0-1 data-current',
                'toaster-step-1-0 data-current',
                'toaster-step-1-1 data-current',
            ].sort()
        );
    });

    it('puts no transition or animation class on a step, its marks, a row name or a ruler number', () => {
        const { container } = render(sequencer({ isPlaying: true, onSelectPad: () => undefined }));
        const parts = container.querySelectorAll(
            '[role=checkbox], [role=checkbox] *, [data-row-name], [data-testid^="toaster-ruler-step-"]'
        );

        expect(parts.length).toBeGreaterThan(16);
        for (const part of parts) {
            expect(part.getAttribute('class')).not.toMatch(/transition|animate-/u);
        }
    });

    it("marks the chosen pad's row and no other", () => {
        render(sequencer({ selectedPadIndex: 1 }));

        expect(cell(1, 0).closest('[data-chosen]')).not.toBeNull();
        expect(cell(0, 0).closest('[data-chosen]')).toBeNull();
    });
});

describe('StepSequencer row names', () => {
    it('chooses the pad when its name is pressed, and says which one is chosen', () => {
        const onSelectPad = vi.fn();
        render(sequencer({ selectedPadIndex: 0, onSelectPad }));

        fireEvent.click(screen.getByRole('button', { name: 'Pad 1' }));

        expect(onSelectPad).toHaveBeenCalledExactlyOnceWith(1);
        expect(screen.getByRole('button', { name: 'Pad 0' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Pad 1' })).toHaveAttribute('aria-pressed', 'false');
    });

    // A native button turns Enter and Space into a click, which jsdom does not; this holds what that needs.
    it('is a native button in the tab order that leaves Enter and Space to the browser', () => {
        render(sequencer({ onSelectPad: () => undefined }));
        const name = rowName('Pad 0');

        expect(name.tagName).toBe('BUTTON');
        expect(name).toHaveAttribute('type', 'button');
        expect(name.tabIndex).toBe(0);
        expect(fireEvent.keyDown(name, { key: 'Enter' })).toBe(true);
        expect(fireEvent.keyDown(name, { key: ' ' })).toBe(true);
    });

    it('stays plain text where nothing can be chosen', () => {
        render(sequencer({ selectedPadIndex: 0 }));

        expect(rowName('Pad 0').tagName).toBe('SPAN');
        expect(screen.queryByRole('button', { name: 'Pad 0' })).toBeNull();
    });
});
