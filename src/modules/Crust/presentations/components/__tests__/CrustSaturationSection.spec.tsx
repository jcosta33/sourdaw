import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { openKnobGestures } from '../../../__tests__/openKnobGestures';
import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustSaturationSection } from '../CrustSaturationSection';

const SATURATION_OFF = 'Turn Saturation on first';
const TYPES = ['Soft', 'Hard', 'Tape', 'Tube', 'Fold'];
const FACTORS = ['Off', '2×', '4×', '8×', '16×', '32×'];

function renderSaturation(patch: Partial<CrustPatch> = {}) {
    const setParam = vi.fn<(key: keyof CrustPatch, value: unknown, transient?: boolean) => void>();
    render(
        <CrustSaturationSection
            patch={{ ...DEFAULT_CRUST_PATCH, ...patch }}
            setParam={setParam}
            gestures={openKnobGestures()}
        />
    );

    return { setParam };
}

const knob = (name: string): HTMLElement => screen.getByRole('slider', { name });
const lamp = (): HTMLElement => screen.getByRole('button', { name: 'Saturation' });

function keys(group: string): HTMLElement[] {
    return within(screen.getByRole('group', { name: group })).getAllByRole('button');
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

const ON = { satEnabled: true, satMix: 50 } as const;

describe('Crust saturation', () => {
    it.each([
        [false, true],
        [true, false],
    ])('switches the stage from %s to %s', (before, after) => {
        const { setParam } = renderSaturation({ satEnabled: before });
        expect(lamp()).toHaveAttribute('aria-pressed', String(before));

        fireEvent.click(lamp());

        expect(setParam).toHaveBeenCalledExactlyOnceWith('satEnabled', after);
    });

    it('offers the five types and the six oversampling factors in order', () => {
        renderSaturation(ON);

        expect(keys('Saturation type').map((key) => key.textContent)).toEqual(TYPES);
        expect(keys('Oversampling').map((key) => key.textContent)).toEqual(FACTORS);
    });

    it.each([
        ['Soft', 'soft'],
        ['Hard', 'hard'],
        ['Tape', 'tape'],
        ['Tube', 'tube'],
        ['Fold', 'fold'],
    ] as const)('presses and writes the %s type', (name, value) => {
        const { setParam } = renderSaturation({ ...ON, satAlgorithm: value });

        expect(choice('Saturation type', name)).toHaveAttribute('aria-pressed', 'true');
        expect(keys('Saturation type').filter((key) => key.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
        fireEvent.click(choice('Saturation type', name));

        expect(setParam).toHaveBeenCalledExactlyOnceWith('satAlgorithm', value);
    });

    it.each([
        ['Off', 1],
        ['2×', 2],
        ['4×', 4],
        ['8×', 8],
        ['16×', 16],
        ['32×', 32],
    ] as const)('presses and writes the %s oversampling factor as a number', (name, factor) => {
        const { setParam } = renderSaturation({ ...ON, oversampling: factor });

        expect(choice('Oversampling', name)).toHaveAttribute('aria-pressed', 'true');
        expect(keys('Oversampling').filter((key) => key.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
        fireEvent.click(choice('Oversampling', name));

        expect(setParam).toHaveBeenCalledExactlyOnceWith('oversampling', factor);
    });

    it('says Drive and Mix with their units', () => {
        renderSaturation({ ...ON, satDrive: 4, satMix: 30 });

        expect(knob('Drive')).toHaveAttribute('aria-valuetext', '4.0 dB');
        expect(knob('Mix')).toHaveAttribute('aria-valuetext', '30%');
    });

    it.each([
        ['Drive', 'satDrive', 4.1],
        ['Mix', 'satMix', 31],
    ] as const)('%s writes its own parameter', (name, key, next) => {
        const { setParam } = renderSaturation({ satEnabled: true, satDrive: 4, satMix: 30 });

        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });

        expect(setParam.mock.calls[0]?.[0]).toBe(key);
        expect(setParam.mock.calls[0]?.[1]).toBeCloseTo(next, 6);
    });

    it('holds its knobs and keys in a group named Saturation', () => {
        renderSaturation(ON);
        const saturation = within(screen.getByRole('group', { name: 'Saturation' }));

        for (const name of ['Drive', 'Mix']) {
            expect(saturation.getByRole('slider', { name })).toBeInTheDocument();
        }
        for (const name of ['Saturation type', 'Oversampling']) {
            expect(saturation.getByRole('group', { name })).toBeInTheDocument();
        }
    });

    it('holds the knobs and type keys dead while the stage is off, with the reason, and writes nothing', () => {
        const { setParam } = renderSaturation({ satEnabled: false, satMix: 50 });

        for (const control of [knob('Drive'), knob('Mix'), ...keys('Saturation type')]) {
            expect(control).toHaveAttribute('aria-disabled', 'true');
            expect(control).toHaveAccessibleDescription(SATURATION_OFF);
        }
        for (const name of ['Drive', 'Mix']) {
            fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
        }
        for (const key of keys('Saturation type')) {
            fireEvent.click(key);
        }

        expect(setParam).not.toHaveBeenCalled();
    });

    it.each([
        [false, 50, 'No effect while Saturation is off.'],
        [true, 0, 'No effect while Mix is 0%.'],
    ])(
        'dims Oversampling with Saturation %s and Mix %s, says why and still takes a choice',
        (satEnabled, satMix, reason) => {
            const { setParam } = renderSaturation({ satEnabled, satMix, oversampling: 1 });

            for (const key of keys('Oversampling')) {
                expect(key).not.toHaveAttribute('aria-disabled');
                expect(key).toHaveAccessibleDescription(reason);
                expect(key.className).not.toMatch(/(?:^|\s)opacity-/u);
            }
            expect(choice('Oversampling', 'Off')).toHaveClass('daw-quiet-chosen', 'text-(--quiet-label)');
            expect(choice('Oversampling', '4×')).toHaveClass('text-choice-idle');
            fireEvent.click(choice('Oversampling', '4×'));

            expect(setParam).toHaveBeenCalledExactlyOnceWith('oversampling', 4);
        }
    );

    it('leaves Oversampling undimmed while the stage is on and mixed in', () => {
        renderSaturation(ON);

        for (const key of keys('Oversampling')) {
            expect(key.className).not.toMatch(/(?:^|\s)opacity-|daw-quiet-chosen|text-label-unavailable/u);
            expect(key).not.toHaveAttribute('aria-describedby');
        }
    });

    it('keeps the knobs and type keys live at 0% Mix, so that Mix can be raised', () => {
        renderSaturation({ satEnabled: true, satMix: 0 });

        for (const control of [knob('Drive'), knob('Mix'), ...keys('Saturation type')]) {
            expect(control).not.toHaveAttribute('aria-disabled', 'true');
        }
    });
});
