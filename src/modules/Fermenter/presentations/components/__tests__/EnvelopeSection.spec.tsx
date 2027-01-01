import { type ReactElement } from 'react';

import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

// A test-only Knob that surfaces its paramId/value and invokes onChange on click.
// Lets us assert the section's param→callback routing without the real drag logic.
function TestKnob({
    paramId,
    value,
    onChange,
}: {
    paramId?: string;
    value: number;
    onChange: (v: number) => void;
}): ReactElement {
    return (
        <button
            type="button"
            data-testid="knob"
            data-paramid={paramId}
            data-value={value}
            onClick={() => onChange(0.42)}
        >
            knob
        </button>
    );
}

// Capture the props the section passes to the picture so we can assert which envelope it
// lets the user drag, and where its writes go, without the real canvas.
let picture: {
    chosen: string;
    amp: { attack: number; sustain: number };
    filter: { attack: number; sustain: number };
    onChange: (stage: 'attack' | 'sustain', value: number) => void;
};
vi.mock('../EnvelopeDisplay', () => ({
    EnvelopeDisplay: (props: typeof picture) => {
        picture = props;
        return <div data-testid="envelope-picture" />;
    },
}));

import { EnvelopeSection as _Section } from '../EnvelopeSection';

const knob = TestKnob as unknown as RotaryKnobComponent;

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        ampA: 0.1,
        ampD: 0.2,
        ampS: 0.7,
        ampR: 0.3,
        filterA: 0.05,
        filterD: 0.15,
        filterS: 0.4,
        filterR: 0.25,
        readPatchValue: () => 0,
        onAmpChange: vi.fn(),
        onFilterChange: vi.fn(),
        ...overrides,
    };
}

const choose = (name: 'Amp' | 'Filter') => fireEvent.click(screen.getByRole('button', { name }));

const paramIdsIn = (group: string) =>
    within(screen.getByRole('group', { name: group }))
        .getAllByTestId('knob')
        .map((element) => element.dataset.paramid);

describe('EnvelopeSection', () => {
    describe('amp/filter toggle', () => {
        it('defaults to the amp envelope as the one to drag', () => {
            render(<_Section {...defaultProps()} />);

            expect(picture.chosen).toBe('Amp');
            expect(picture.amp.attack).toBe(0.1);
            expect(screen.getByRole('button', { name: 'Amp' })).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('button', { name: 'Filter' })).toHaveAttribute('aria-pressed', 'false');
        });

        it('hands the filter envelope to the picture on Filter click', () => {
            render(<_Section {...defaultProps()} />);
            choose('Filter');

            expect(picture.chosen).toBe('Filter');
            expect(picture.filter.attack).toBe(0.05);
            expect(picture.filter.sustain).toBe(0.4);
        });

        it('switches back to amp on Amp click', () => {
            render(<_Section {...defaultProps()} />);
            choose('Filter');
            choose('Amp');

            expect(picture.chosen).toBe('Amp');
        });

        it('keeps all eight knobs, in order, and writes nothing when the choice changes', () => {
            const onAmpChange = vi.fn();
            const onFilterChange = vi.fn();
            render(<_Section {...defaultProps({ onAmpChange, onFilterChange })} />);
            const amp = ['ampAttack', 'ampDecay', 'ampSustain', 'ampRelease'];
            const filter = ['filterAttack', 'filterDecay', 'filterSustain', 'filterRelease'];

            for (const name of ['Filter', 'Amp'] as const) {
                choose(name);
                expect(paramIdsIn('Amp envelope')).toEqual(amp);
                expect(paramIdsIn('Filter envelope')).toEqual(filter);
            }
            expect(onAmpChange).not.toHaveBeenCalled();
            expect(onFilterChange).not.toHaveBeenCalled();
        });
    });

    describe('knob value formatting', () => {
        it('renders times in ms, from a second up in s, and sustain as a percentage', () => {
            render(<_Section {...defaultProps({ ampA: 0.12, ampD: 0.34, ampS: 0.6, ampR: 2.5 })} />);

            expect(screen.getByText('120 ms')).toBeTruthy();
            expect(screen.getByText('340 ms')).toBeTruthy();
            expect(screen.getByText('60%')).toBeTruthy();
            expect(screen.getByText('2.50 s')).toBeTruthy();
        });

        it('shows a stored value that is no number as the default', () => {
            render(<_Section {...defaultProps({ ampA: Number.NaN })} />);

            expect(screen.getByText('10 ms')).toBeTruthy();
            expect(picture.amp.attack).toBe(0.01);
        });
    });

    describe('param routing via knob onChange', () => {
        it('routes amp Attack knob changes to onAmpChange with the ampAttack key', () => {
            const onAmpChange = vi.fn();
            render(<_Section {...defaultProps({ onAmpChange })} />);
            // the amp Attack knob is the first; clicking it calls onChange(0.42)
            fireEvent.click(screen.getAllByTestId('knob')[0]!);
            expect(onAmpChange).toHaveBeenCalledWith('ampAttack', 0.42);
        });

        it('routes filter Sustain knob changes to onFilterChange with the filterSustain key', () => {
            const onFilterChange = vi.fn();
            render(<_Section {...defaultProps({ onFilterChange })} />);
            // the filter knobs follow the four amp knobs; Sustain is the third of them
            fireEvent.click(screen.getAllByTestId('knob')[6]!);
            expect(onFilterChange).toHaveBeenCalledWith('filterSustain', 0.42);
        });
    });

    describe('picture drag routing', () => {
        it('routes a picture attack drag to onAmpChange in amp mode', () => {
            const onAmpChange = vi.fn();
            render(<_Section {...defaultProps({ onAmpChange })} />);
            picture.onChange('attack', 0.9);
            expect(onAmpChange).toHaveBeenCalledWith('ampAttack', 0.9);
        });

        it('routes a picture sustain drag to onFilterChange in filter mode', () => {
            const onFilterChange = vi.fn();
            render(<_Section {...defaultProps({ onFilterChange })} />);
            choose('Filter');
            picture.onChange('sustain', 0.3);
            expect(onFilterChange).toHaveBeenCalledWith('filterSustain', 0.3);
        });
    });
});
