import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { SourceRow } from '../SourceRow';

// The suite's tooltip stub prints every reason at rest; these cases are about when it shows.
vi.unmock('#/components/ui/tooltip');

const NOT_SQUARE = "Only the Analog engine's square wave uses Width.";
const UNISON = 'No effect while Unison has more than one voice.';

type OnParam = Parameters<typeof SourceRow>[0]['onParam'];

function row(overrides: Partial<FermenterPatch>, onParam: OnParam) {
    return <SourceRow patch={{ ...DEFAULT_PATCH, ...overrides }} onParam={onParam} />;
}

function renderRow(overrides: Partial<FermenterPatch> = {}) {
    const onParam = vi.fn<OnParam>();
    const view = render(row(overrides, onParam), { wrapper: TooltipProvider });
    return { ...view, onParam };
}

const knob = (name: string) => screen.getByRole('slider', { name });
const group = (name: string) => within(screen.getByRole('group', { name }));
/** The dial, which is all of a dimmed knob that fades. */
const dial = (name: string) => knob(name).querySelector('.rounded-full');
const knobNames = (name: string) =>
    group(name)
        .getAllByRole('slider')
        .map((slider) => slider.getAttribute('aria-label'));

/** Every knob of the row: its name, parameter, range, default, the value one arrow press up sends. */
const KNOBS = [
    ['Level', 'oscLevel', 0, 1, 0.8, 0.5, 0.51],
    ['Coarse', 'oscCoarse', -24, 24, 0, 3, 4],
    ['Fine', 'oscFine', -100, 100, 0, 3, 3.1],
    ['Pulse width', 'pulseWidth', 0.05, 0.95, 0.5, 0.3, 0.31],
    ['Voices', 'unisonVoices', 1, 16, 1, 6, 7],
    ['Detune', 'unisonDetune', 0, 100, 15, 40, 41],
    ['Spread', 'unisonSpread', 0, 1, 0.7, 0.5, 0.51],
    ['Noise level', 'noiseLevel', 0, 1, 0, 0.5, 0.51],
] as const;

describe('Source, Unison and Noise', () => {
    it('groups the knobs under their names', () => {
        renderRow();

        expect(knobNames('Source')).toEqual(['Level', 'Coarse', 'Fine', 'Pulse width']);
        expect(knobNames('Unison')).toEqual(['Voices', 'Detune', 'Spread']);
        expect(knobNames('Noise')).toEqual(['Noise level']);
        expect(group('Noise').getByText('Level')).toBeInTheDocument();
        expect(group('Source').getByText('Width')).toBeInTheDocument();
    });

    it.each([2, 3, 4, 5, 6])('keeps Source and Noise and leaves Unison out on engine %s', (oscEngine) => {
        renderRow({ oscEngine });

        expect(knobNames('Source')).toEqual(['Level', 'Coarse', 'Fine', 'Pulse width']);
        expect(knobNames('Noise')).toEqual(['Noise level']);
        expect(screen.queryByRole('group', { name: 'Unison' })).not.toBeInTheDocument();
        expect(screen.queryByRole('slider', { name: 'Voices' })).not.toBeInTheDocument();
    });

    it.each(KNOBS)('routes %s to %s with its range, step and default', (name, key, min, max, fallback, stored, up) => {
        const { onParam } = renderRow({ [key]: stored });

        expect(knob(name)).toHaveAttribute('aria-valuemin', String(min));
        expect(knob(name)).toHaveAttribute('aria-valuemax', String(max));
        expect(knob(name)).toHaveAttribute('aria-valuenow', String(stored));

        fireEvent.keyDown(knob(name), { key: 'ArrowUp' });
        expect(onParam).toHaveBeenLastCalledWith(key, expect.closeTo(up, 5));

        fireEvent.doubleClick(knob(name));
        expect(onParam).toHaveBeenLastCalledWith(key, fallback);
    });

    it('offers the three noise colours, marks the chosen one and routes each to noiseColor', () => {
        const { onParam } = renderRow({ noiseColor: 2 });
        const keys = group('Noise colour');

        expect(keys.getAllByRole('button').map((key) => key.textContent)).toEqual(['White', 'Pink', 'Brown']);
        expect(keys.getByRole('button', { name: 'Brown' })).toHaveAttribute('aria-pressed', 'true');
        expect(keys.getByRole('button', { name: 'White' })).toHaveAttribute('aria-pressed', 'false');
        for (const [index, name] of ['White', 'Pink', 'Brown'].entries()) {
            fireEvent.click(keys.getByRole('button', { name }));
            expect(onParam).toHaveBeenLastCalledWith('noiseColor', index);
        }
    });

    it('prints every value with its unit and sign', () => {
        renderRow({
            oscEngine: 0,
            oscLevel: 0.8,
            oscCoarse: -12,
            oscFine: 6,
            pulseWidth: 0.5,
            unisonVoices: 6,
            unisonDetune: 40,
            unisonSpread: 1,
            noiseLevel: 0.08,
        });

        const printed = [
            ['Level', '80%'],
            ['Coarse', '−12 st'],
            ['Fine', '+6 ct'],
            ['Pulse width', '50%'],
            ['Voices', '6'],
            ['Detune', '40 ct'],
            ['Spread', '100%'],
            ['Noise level', '8%'],
        ] as const;
        for (const [name, text] of printed) {
            expect(screen.getByText(text)).toBeInTheDocument();
            expect(knob(name)).toHaveAttribute('aria-valuetext', text);
        }
    });

    it.each([
        ['oscFine', 6.3, 'Fine', '+6 ct', '+6.3 ct'],
        ['oscFine', -0.4, 'Fine', '0 ct', '−0.4 ct'],
        ['oscCoarse', 2.5, 'Coarse', '+3 st', '+2.5 st'],
        ['oscLevel', 0.555, 'Level', '56%', '55.5%'],
        ['pulseWidth', 0.215, 'Pulse width', '22%', '21.5%'],
        ['unisonDetune', 23.6, 'Detune', '24 ct', '23.6 ct'],
        ['unisonSpread', 0.555, 'Spread', '56%', '55.5%'],
        ['noiseLevel', 0.081, 'Noise level', '8%', '8.1%'],
    ] as const)('prints %s of %s rounded and says it exactly', (key, stored, name, printed, spoken) => {
        renderRow({ [key]: stored });

        expect(screen.getByText(printed)).toBeInTheDocument();
        expect(knob(name)).toHaveAttribute('aria-valuetext', spoken);
    });

    it.each([
        [3.655078125, 3],
        [3.99999999, 4],
        [0.5, 1],
        [16.9, 16],
    ])('shows a stored %s as %s voices and leaves it stored', (stored, shown) => {
        const { onParam } = renderRow({ unisonVoices: stored });

        expect(knob('Voices')).toHaveAttribute('aria-valuenow', String(shown));
        expect(knob('Voices')).toHaveAttribute('aria-valuetext', String(shown));
        expect(screen.getByText(String(shown))).toBeInTheDocument();
        expect(onParam).not.toHaveBeenCalled();
    });

    it('steps from the shown voice count', () => {
        const { onParam } = renderRow({ unisonVoices: 3.655078125 });

        fireEvent.keyDown(knob('Voices'), { key: 'ArrowRight' });

        expect(onParam).toHaveBeenLastCalledWith('unisonVoices', 4);
    });

    describe('Width', () => {
        it.each([
            ['the Wavetable engine', { oscEngine: 0, oscWaveform: 2 }, NOT_SQUARE],
            ['the Analog saw', { oscEngine: 1, oscWaveform: 1 }, NOT_SQUARE],
            ['the FM engine', { oscEngine: 2, oscWaveform: 2 }, NOT_SQUARE],
            ['the Analog square in unison', { oscEngine: 1, oscWaveform: 2, unisonVoices: 3 }, UNISON],
        ])('dims on %s, says why once on focus and can still be set', async (_state, patch, reason) => {
            const { onParam } = renderRow(patch);
            const width = knob('Pulse width');

            expect(dial('Pulse width')).toHaveClass('opacity-45');
            expect(width).not.toHaveAttribute('aria-disabled');
            expect(width).toHaveAccessibleDescription(reason);

            act(() => width.focus());
            expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
            expect(width.parentElement?.closest('[aria-describedby]')).toBeNull();

            fireEvent.keyDown(width, { key: 'ArrowUp' });
            expect(onParam).toHaveBeenLastCalledWith('pulseWidth', 0.51);
        });

        it('is live on the Analog square with one voice', () => {
            renderRow({ oscEngine: 1, oscWaveform: 2, unisonVoices: 1 });

            expect(dial('Pulse width')).not.toHaveClass('opacity-45');
            expect(knob('Pulse width')).not.toHaveAccessibleDescription();
        });

        it('writes a step on the live Analog square to pulseWidth, once', () => {
            const { onParam } = renderRow({ oscEngine: 1, oscWaveform: 2, unisonVoices: 1, pulseWidth: 0.3 });

            fireEvent.keyDown(knob('Pulse width'), { key: 'ArrowUp' });

            expect(onParam).toHaveBeenCalledExactlyOnceWith('pulseWidth', expect.closeTo(0.31, 5));
        });

        it('keeps the focus on Width when its reason goes and comes back', () => {
            const { rerender, onParam } = renderRow({ oscEngine: 0 });
            const width = knob('Pulse width');
            act(() => width.focus());

            rerender(row({ oscEngine: 1, oscWaveform: 2 }, onParam));
            expect(dial('Pulse width')).not.toHaveClass('opacity-45');
            expect(width).toHaveFocus();

            rerender(row({ oscEngine: 0 }, onParam));
            expect(knob('Pulse width')).toBe(width);
            expect(width).toHaveFocus();
        });
    });

    it('draws Coarse and Fine from the middle of their ring, and no other knob', () => {
        // Every value off its lowest and off its middle, where the two kinds of ring would look alike or empty.
        renderRow({
            oscLevel: 0.8,
            oscCoarse: -12,
            oscFine: 6,
            pulseWidth: 0.3,
            unisonVoices: 6,
            unisonDetune: 40,
            unisonSpread: 0.2,
            noiseLevel: 0.45,
        });

        // A ring drawn from the middle starts unlit; one drawn from the start of the sweep starts lit.
        const fromMiddle = screen
            .getAllByRole('slider')
            .map((slider) => slider.getAttribute('aria-label') ?? '')
            .filter((name) => dial(name)?.getAttribute('style')?.includes('from 225deg, var(--color-knob-track) 0deg'));

        expect(fromMiddle).toEqual(['Coarse', 'Fine']);
    });
});
