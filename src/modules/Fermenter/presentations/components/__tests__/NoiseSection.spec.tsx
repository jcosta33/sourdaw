import { type ReactElement } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { NoiseSection } from '../NoiseSection';

// Test-only Knob: surfaces paramId and invokes onChange on click, so we can
// assert the section's param→callback routing without the real drag logic.
function TestKnob({ paramId, onChange }: { paramId?: string; onChange: (v: number) => void }): ReactElement {
    return (
        <button type="button" data-testid="knob" data-paramid={paramId} onClick={() => onChange(0.9)}>
            knob
        </button>
    );
}

const knob = TestKnob as unknown as RotaryKnobComponent;

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        noiseLevel: 0,
        noiseColor: 0,
        onNoiseLevelChange: vi.fn(),
        onNoiseColorChange: vi.fn(),
        ...overrides,
    };
}

describe('NoiseSection', () => {
    describe('noise color selection', () => {
        it('routes a noise-color chip click to onNoiseColorChange with the clicked index', () => {
            const onNoiseColorChange = vi.fn();
            render(<NoiseSection {...defaultProps({ onNoiseColorChange })} />);
            // NOISE_COLOR_NAMES = ['White','Pink','Brown']
            fireEvent.click(screen.getByText('White'));
            expect(onNoiseColorChange).toHaveBeenLastCalledWith(0);
            fireEvent.click(screen.getByText('Brown'));
            expect(onNoiseColorChange).toHaveBeenLastCalledWith(2);
        });
    });

    describe('knob routing', () => {
        it('routes the Noise level knob to onNoiseLevelChange', () => {
            const onNoiseLevelChange = vi.fn();
            render(<NoiseSection {...defaultProps({ onNoiseLevelChange })} />);
            const noiseKnob = screen.getByTestId('knob');
            expect(noiseKnob.dataset.paramid).toBe('noiseLevel');
            fireEvent.click(noiseKnob);
            expect(onNoiseLevelChange).toHaveBeenCalledWith(0.9);
        });
    });
});
