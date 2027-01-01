import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { createDefaultPatch } from '../../../models/LevainPatch';
import { LegatoTuning } from '../LegatoTuning';

function canvas2d(): CanvasRenderingContext2D {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new Error('expected the 2d canvas stub');
    }
    return ctx;
}

describe('LegatoTuning — font after fonts load', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
        Reflect.deleteProperty(document, 'fonts');
    });

    it('repaints the timing labels in the app font once fonts finish loading', () => {
        document.documentElement.style.setProperty('--font-sans', 'Made Up Sans');
        resetResolvedTokenCache();
        const fonts = Object.assign(new EventTarget(), { status: 'loaded', ready: Promise.resolve() });
        Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
        const ctx = canvas2d();
        const patch = createDefaultPatch('violin-1');
        render(<LegatoTuning config={patch.legato} onChange={vi.fn()} />);
        expect(ctx.font).toContain('Made Up Sans');

        document.documentElement.style.setProperty('--font-sans', 'Later Sans');
        resetResolvedTokenCache();
        ctx.font = '';
        act(() => {
            fonts.dispatchEvent(new Event('loadingdone'));
        });

        expect(ctx.font).toContain('Later Sans');
    });
});

// Expose each RotaryKnob as a plain range input keyed by its max so a knob's
// onChange (and the panel's value transform) is observable.
vi.mock('#/components/daw/RotaryKnob', () => ({
    RotaryKnob: ({ value, onChange, max }: { value: number; onChange: (v: number) => void; max: number }) => (
        <input
            type="range"
            data-testid={`knob-max-${max}`}
            value={value}
            onChange={(event) => onChange(Number(event.target.value))}
        />
    ),
}));

describe('LegatoTuning', () => {
    it('should render', () => {
        const patch = createDefaultPatch('violin-1');
        const { container } = render(<LegatoTuning config={patch.legato} onChange={vi.fn()} />);
        expect(container.querySelector('canvas')).toBeTruthy();
    });

    it.each([
        [true, 'Legato On'],
        [false, 'Legato Off'],
    ])('flips legato.enabled %s through onChange from the key reading %s', (enabled, name) => {
        const patch = createDefaultPatch('violin-1');
        const onChange = vi.fn();

        render(<LegatoTuning config={{ ...patch.legato, enabled }} onChange={onChange} />);

        fireEvent.click(screen.getByRole('button', { name }));

        expect(onChange.mock.calls).toEqual([[{ enabled: !enabled }]]);
    });

    it('toggles adaptiveSpeed through onChange', () => {
        const patch = createDefaultPatch('violin-1');
        const onChange = vi.fn();

        render(<LegatoTuning config={{ ...patch.legato, adaptiveSpeed: true }} onChange={onChange} />);

        fireEvent.click(screen.getByRole('button', { name: /adaptive on/i }));

        expect(onChange).toHaveBeenCalledWith({ adaptiveSpeed: false });
    });

    it('rounds the portamento-velocity knob value in onChange', () => {
        const patch = createDefaultPatch('violin-1');
        const onChange = vi.fn();

        render(<LegatoTuning config={patch.legato} onChange={onChange} />);

        // The portamento-velocity knob is the only one with max=127; it rounds.
        fireEvent.change(screen.getByTestId('knob-max-127'), { target: { value: '72.6' } });

        expect(onChange).toHaveBeenCalledWith({ portamentoVelocityThreshold: 73 });
    });
});
