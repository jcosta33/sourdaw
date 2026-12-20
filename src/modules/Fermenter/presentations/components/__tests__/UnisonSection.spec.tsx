import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { UnisonSection } from '../UnisonSection';

// Test-only Knob: surfaces paramId and invokes onChange on click.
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
        <button type="button" data-testid="knob" data-paramid={paramId} data-value={value} onClick={() => onChange(7)}>
            knob
        </button>
    );
}

const knob = TestKnob as unknown as RotaryKnobComponent;

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        voices: 1,
        detune: 15,
        spread: 0.7,
        onVoicesChange: vi.fn(),
        onDetuneChange: vi.fn(),
        onSpreadChange: vi.fn(),
        ...overrides,
    };
}

describe('UnisonSection', () => {
    describe('readout formatting', () => {
        it('renders the voice count as an integer', () => {
            render(<UnisonSection {...defaultProps({ voices: 4 })} />);
            expect(screen.getByText('4')).toBeInTheDocument();
        });

        it('rounds the detune to whole cents', () => {
            render(<UnisonSection {...defaultProps({ detune: 23.6 })} />);
            expect(screen.getByText('24ct')).toBeInTheDocument();
        });

        it('formats the stereo spread as a whole-number percentage', () => {
            render(<UnisonSection {...defaultProps({ spread: 0.555 })} />);
            // 0.555 * 100 = 55.5 → rounds to 56
            expect(screen.getByText('56%')).toBeInTheDocument();
        });
    });

    describe('knob routing', () => {
        it('routes Voices/Detune/Spread knobs to their callbacks', () => {
            const onVoicesChange = vi.fn();
            const onDetuneChange = vi.fn();
            const onSpreadChange = vi.fn();
            render(<UnisonSection {...defaultProps({ onVoicesChange, onDetuneChange, onSpreadChange })} />);
            const knobs = screen.getAllByTestId('knob');
            expect(knobs[0]!.dataset.paramid).toBe('unisonVoices');
            expect(knobs[1]!.dataset.paramid).toBe('unisonDetune');
            expect(knobs[2]!.dataset.paramid).toBe('unisonSpread');

            fireEvent.click(knobs[0]!);
            expect(onVoicesChange).toHaveBeenLastCalledWith(7);
            fireEvent.click(knobs[1]!);
            expect(onDetuneChange).toHaveBeenLastCalledWith(7);
            fireEvent.click(knobs[2]!);
            expect(onSpreadChange).toHaveBeenLastCalledWith(7);
        });
    });

    it('renders with the real RotaryKnob when no override is supplied', () => {
        const props = defaultProps({ rotaryKnob: undefined });
        delete (props as Record<string, unknown>).rotaryKnob;
        // Exercises the default-param branch (Knob = RotaryKnob).
        const { container } = render(<UnisonSection {...props} />);
        expect(container.firstChild).toBeTruthy();
    });
});

describe('UnisonSection with the real knob', () => {
    function ControlledUnison({ initialVoices }: { initialVoices: number }): ReactElement {
        const [voices, setVoices] = useState(initialVoices);
        return (
            <UnisonSection
                voices={voices}
                detune={23.6}
                spread={0.555}
                onVoicesChange={setVoices}
                onDetuneChange={vi.fn()}
                onSpreadChange={vi.fn()}
            />
        );
    }

    it('shows the effective fractional voice count and steps from it', () => {
        render(<ControlledUnison initialVoices={3.655078125} />);
        const voices = screen.getByRole('slider', { name: 'Voices' });
        expect(voices).toHaveAttribute('aria-valuenow', '3');
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('24ct')).toBeInTheDocument();
        expect(screen.getByText('56%')).toBeInTheDocument();
        fireEvent.keyDown(voices, { key: 'ArrowRight' });
        expect(voices).toHaveAttribute('aria-valuenow', '4');
        expect(screen.getByText('4')).toBeInTheDocument();
        fireEvent.keyDown(voices, { key: 'ArrowLeft' });
        expect(voices).toHaveAttribute('aria-valuenow', '3');
        expect(screen.getByText('3')).toBeInTheDocument();
    });

    it.each([
        { raw: 3.99999999, effective: '4' },
        { raw: 0.5, effective: '1' },
        { raw: 16.9, effective: '16' },
    ])('shows $effective voices for the raw value $raw', ({ raw, effective }) => {
        render(<ControlledUnison initialVoices={raw} />);
        expect(screen.getByRole('slider', { name: 'Voices' })).toHaveAttribute('aria-valuenow', effective);
        expect(screen.getByText(effective)).toBeInTheDocument();
    });
});
