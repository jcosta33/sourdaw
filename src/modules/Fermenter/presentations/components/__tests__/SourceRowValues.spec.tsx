/**
 * The row's ranges against the parameter definitions, what each value prints and says at the places where
 * wrong rounding would show, the names it carries, and every state of Width.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { SourceRow } from '../SourceRow';

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";
const UNISON = 'No effect while Unison has more than one voice.';

type OnParam = Parameters<typeof SourceRow>[0]['onParam'];

function renderRow(overrides: Partial<FermenterPatch> = {}) {
    const onParam = vi.fn<OnParam>();
    render(<SourceRow patch={{ ...DEFAULT_PATCH, ...overrides }} onParam={onParam} />);
    return onParam;
}

const knob = (name: string) => screen.getByRole('slider', { name });
const group = (name: string) => screen.getByRole('group', { name });

/** Each knob's step, a value between its ends, and the parameter it sets. */
const KNOBS = [
    ['Level', 'oscLevel', 0.01, 0.5],
    ['Coarse', 'oscCoarse', 1, 3],
    ['Fine', 'oscFine', 0.1, 3],
    ['Pulse width', 'pulseWidth', 0.01, 0.3],
    ['Voices', 'unisonVoices', 1, 6],
    ['Detune', 'unisonDetune', 1, 40],
    ['Spread', 'unisonSpread', 0.01, 0.5],
    ['Noise level', 'noiseLevel', 0.01, 0.5],
] as const;

describe('Source, Unison and Noise values', () => {
    it.each(KNOBS)('gives %s the ends and default defined for %s, and steps by %s', (name, key, step, between) => {
        const param = FERMENTER_PARAMS.find((entry) => entry.id === key);
        if (!param) {
            throw new Error(`No definition for ${key}`);
        }
        const onParam = renderRow({ [key]: between });
        const control = knob(name);

        fireEvent.keyDown(control, { key: 'Home' });
        fireEvent.keyUp(control, { key: 'Home' });
        expect(onParam).toHaveBeenLastCalledWith(key, param.min);
        fireEvent.keyDown(control, { key: 'End' });
        fireEvent.keyUp(control, { key: 'End' });
        expect(onParam).toHaveBeenLastCalledWith(key, param.max);
        // Home and End leave the knob's live value at the end it went to.
        fireEvent.keyDown(control, { key: 'ArrowDown' });
        fireEvent.keyUp(control, { key: 'ArrowDown' });
        expect(onParam).toHaveBeenLastCalledWith(key, expect.closeTo(param.max - step, 5));
        fireEvent.doubleClick(control);
        expect(onParam).toHaveBeenLastCalledWith(key, param.default);
        expect(param.step ?? step).toBe(step);
    });

    // Voices is left out: the engine plays whole voices, so Shift moves it by one.
    it.each(KNOBS.filter(([name]) => name !== 'Voices'))(
        'moves %s (%s) by a tenth of its step of %s from %s with Shift',
        (name, key, step, between) => {
            const onParam = renderRow({ [key]: between });

            fireEvent.keyDown(knob(name), { key: 'ArrowUp', shiftKey: true });

            expect(onParam).toHaveBeenLastCalledWith(key, expect.closeTo(between + step / 10, 5));
        }
    );

    it.each([
        ['oscLevel', 'Level', 0, '0%', '0%'],
        ['oscLevel', 'Level', 1, '100%', '100%'],
        ['oscLevel', 'Level', 0.804, '80%', '80.4%'],
        ['oscLevel', 'Level', 0.806, '81%', '80.6%'],
        ['oscLevel', 'Level', 0.12345, '12%', '12.3%'],
        ['pulseWidth', 'Pulse width', 0.05, '5%', '5%'],
        ['unisonSpread', 'Spread', 0.004, '0%', '0.4%'],
        ['noiseLevel', 'Noise level', 0.996, '100%', '99.6%'],
        ['oscCoarse', 'Coarse', -24, '−24 st', '−24 st'],
        ['oscCoarse', 'Coarse', 24, '+24 st', '+24 st'],
        ['oscCoarse', 'Coarse', 0, '0 st', '0 st'],
        ['oscFine', 'Fine', -100, '−100 ct', '−100 ct'],
        ['oscFine', 'Fine', 6.3, '+6 ct', '+6.3 ct'],
        ['oscFine', 'Fine', 6.7, '+7 ct', '+6.7 ct'],
        ['oscFine', 'Fine', -6.3, '−6 ct', '−6.3 ct'],
        ['oscFine', 'Fine', -6.7, '−7 ct', '−6.7 ct'],
        ['oscFine', 'Fine', 0.123, '0 ct', '+0.12 ct'],
        ['oscFine', 'Fine', 0.01, '0 ct', '+0.01 ct'],
        ['oscFine', 'Fine', -0.004, '0 ct', '0 ct'],
        ['oscFine', 'Fine', 0.1 + 0.2, '0 ct', '+0.3 ct'],
        ['oscFine', 'Fine', 12.34, '+12 ct', '+12.34 ct'],
        ['unisonDetune', 'Detune', 0, '0 ct', '0 ct'],
        ['unisonDetune', 'Detune', 23.4, '23 ct', '23.4 ct'],
        ['unisonDetune', 'Detune', 23.66, '24 ct', '23.7 ct'],
        ['unisonDetune', 'Detune', 100, '100 ct', '100 ct'],
    ] as const)('prints %s on %s at %s as %s and says %s', (key, name, stored, printed, spoken) => {
        renderRow({ [key]: stored });

        const holder = knob(name).closest<HTMLElement>('[data-slot="device-knob"]');
        expect(holder?.lastElementChild?.textContent).toBe(printed);
        expect(knob(name)).toHaveAttribute('aria-valuetext', spoken);
    });

    // Voices is left out: a Shift step is a fraction of a voice, which the engine does not play.
    const STARTS = [
        ['Level', 'oscLevel', [0, 0.1, 0.555, 0.8, 0.98]],
        ['Coarse', 'oscCoarse', [-24, -1, 0, 7, 22]],
        ['Fine', 'oscFine', [-100, -0.01, 0, 0.1, 12.31, 12.34, 99]],
        ['Pulse width', 'pulseWidth', [0.05, 0.215, 0.5, 0.93]],
        ['Detune', 'unisonDetune', [0, 0.1, 15, 23.6, 98]],
        ['Spread', 'unisonSpread', [0, 0.004, 0.7, 0.98]],
        ['Noise level', 'noiseLevel', [0, 0.081, 0.5, 0.98]],
    ] as const;
    const STEPS = STARTS.flatMap(([name, key, starts]) =>
        starts.flatMap((start) => [false, true].map((shiftKey) => ({ name, key, start, shiftKey })))
    );

    it.each(STEPS)(
        'says something new after a step of $name up from $start (Shift: $shiftKey)',
        ({ name, key, start, shiftKey }) => {
            const onParam = vi.fn<OnParam>();
            const row = (value: number) => <SourceRow patch={{ ...DEFAULT_PATCH, [key]: value }} onParam={onParam} />;
            const view = render(row(start));
            const spoken = () => knob(name).getAttribute('aria-valuetext');
            const before = spoken();

            fireEvent.keyDown(knob(name), { key: 'ArrowUp', shiftKey });
            const next = onParam.mock.lastCall?.[1];
            if (next === undefined) {
                throw new Error(`${name} did not step`);
            }
            view.rerender(row(next));

            expect(spoken()).not.toBe(before);
            expect(spoken()).not.toMatch(/\.\d{3}/u);
        }
    );

    it.each([
        [-2, '1'],
        [Number.NaN, '1'],
        [40, '16'],
        [1.9, '1'],
        [2.5, '2'],
    ])('shows and says a stored %s as %s voices', (stored, voices) => {
        const onParam = renderRow({ unisonVoices: stored });

        expect(knob('Voices')).toHaveAttribute('aria-valuenow', voices);
        expect(knob('Voices')).toHaveAttribute('aria-valuetext', voices);
        expect(knob('Voices').closest('[data-slot="device-knob"]')?.lastElementChild?.textContent).toBe(voices);
        expect(onParam).not.toHaveBeenCalled();
    });

    it('prints the names under the knobs in order, under a heading for each group', () => {
        renderRow();

        const printed = (name: string) =>
            Array.from(group(name).querySelectorAll('[data-slot="device-knob"] > span:first-of-type')).map(
                (caption) => caption.textContent
            );
        expect(printed('Source')).toEqual(['Level', 'Coarse', 'Fine', 'Width']);
        expect(printed('Unison')).toEqual(['Voices', 'Detune', 'Spread']);
        expect(printed('Noise')).toEqual(['Level']);
        for (const name of ['Source', 'Unison', 'Noise']) {
            expect(within(group(name)).getByRole('heading', { level: 3, name })).toBeInTheDocument();
        }
    });

    it.each([0, 1, 2])('marks noise colour %s and no other', (noiseColor) => {
        renderRow({ noiseColor });

        const keys = within(group('Noise colour')).getAllByRole('button');
        expect(keys.map((key) => key.getAttribute('aria-pressed'))).toEqual(
            [0, 1, 2].map((index) => String(index === noiseColor))
        );
    });

    const ENGINES = [0, 1, 2, 3, 4, 5, 6];
    const WAVEFORMS = [0, 1, 2, 3];
    const STATES = ENGINES.flatMap((oscEngine) =>
        WAVEFORMS.flatMap((oscWaveform) =>
            [1, 1.9, 2].map((unisonVoices) => ({ oscEngine, oscWaveform, unisonVoices }))
        )
    );

    it.each(STATES)(
        'describes Width, and Width alone, with engine $oscEngine, waveform $oscWaveform, $unisonVoices voices',
        (state) => {
            renderRow(state);
            const square = state.oscEngine === 1 && state.oscWaveform === 2;
            const inSquare = state.unisonVoices >= 2 ? UNISON : null;
            const reason = square ? inSquare : NOT_SQUARE;

            const described = screen.getAllByRole('slider').filter((slider) => slider.hasAttribute('aria-describedby'));
            expect(described.map((slider) => slider.getAttribute('aria-label'))).toEqual(
                reason === null ? [] : ['Pulse width']
            );
            const faded = screen.getAllByRole('slider').filter((slider) => slider.querySelector('.opacity-45'));
            expect(faded).toEqual(described);
            expect(knob('Pulse width')).toHaveAccessibleDescription(reason ?? '');
        }
    );
});
