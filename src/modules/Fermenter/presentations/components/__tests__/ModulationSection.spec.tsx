import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { ModulationSection } from '../ModulationSection';

function renderSection(patch: Partial<FermenterPatch> = {}) {
    const onParam = vi.fn();
    render(<ModulationSection patch={{ ...DEFAULT_PATCH, ...patch }} onParam={onParam} />, {
        wrapper: TooltipProvider,
    });
    return onParam;
}

const knob = (name: string) => screen.getByRole('slider', { name });
const picture = (name: RegExp) => screen.getByRole('img', { name });
const curveOf = (name: RegExp) => picture(name).querySelector('[data-curve]');
const modeKey = (name: string) =>
    within(screen.getByRole('group', { name: 'Glide mode' })).getByRole('button', { name });

function press(name: string, key: string): void {
    const control = knob(name);
    control.focus();
    fireEvent.keyDown(control, { key });
    fireEvent.keyUp(control, { key });
}

afterEach(cleanup);

describe('ModulationSection', () => {
    it('stands the knobs and keys in the Contour, Steps, Chaos and Glide groups', () => {
        renderSection();
        const names = (group: string) =>
            within(screen.getByRole('group', { name: group }))
                .getAllByRole('slider')
                .map((slider) => slider.getAttribute('aria-label'));

        expect(names('Contour')).toEqual(['MSEG to filter']);
        expect(names('Steps')).toEqual(['Step sequencer rate', 'Step sequencer to pitch']);
        expect(names('Chaos')).toEqual(['Chaos amount', 'Chaos speed', 'Oscillator drift']);
        expect(names('Glide')).toEqual(['Portamento time']);
        expect(
            within(screen.getByRole('group', { name: 'Glide' })).getByRole('group', { name: 'Glide mode' })
        ).toBeInTheDocument();
    });

    it.each([
        ['MSEG to filter', 'msegToFilter', 0.01],
        ['Step sequencer rate', 'seqRate', 4.1],
        ['Step sequencer to pitch', 'seqToPitch', 0.01],
        ['Chaos amount', 'chaosAmount', 0.01],
        ['Chaos speed', 'chaosSpeed', 1.01],
        ['Oscillator drift', 'oscDrift', 0.01],
        ['Portamento time', 'portamentoTime', 0.01],
    ])('writes one step of %s to %s', (name, key, value) => {
        const onParam = renderSection();
        press(name, 'ArrowUp');

        expect(onParam.mock.calls).toEqual([
            [key, expect.closeTo(value, 6)],
            [key, expect.closeTo(value, 6)],
        ]);
    });

    it.each([
        ['MSEG to filter', -1, 1],
        ['Step sequencer rate', 0.5, 20],
        ['Step sequencer to pitch', -1, 1],
        ['Chaos amount', 0, 1],
        ['Chaos speed', 0.01, 10],
        ['Oscillator drift', 0, 1],
        ['Portamento time', 0, 2],
    ])('holds %s to %s and %s', (name, min, max) => {
        renderSection();

        expect(knob(name)).toHaveAttribute('aria-valuemin', String(min));
        expect(knob(name)).toHaveAttribute('aria-valuemax', String(max));
    });

    it.each([
        ['MSEG to filter', 'msegToFilter', 0],
        ['Step sequencer rate', 'seqRate', 4],
        ['Step sequencer to pitch', 'seqToPitch', 0],
        ['Chaos amount', 'chaosAmount', 0],
        ['Chaos speed', 'chaosSpeed', 1],
        ['Oscillator drift', 'oscDrift', 0],
        ['Portamento time', 'portamentoTime', 0],
    ])('resets %s on a double click to the definition of %s', (name, key, value) => {
        const onParam = renderSection({
            msegToFilter: 0.5,
            seqRate: 8,
            seqToPitch: -0.5,
            chaosAmount: 0.4,
            chaosSpeed: 3,
            oscDrift: 0.2,
            portamentoTime: 0.5,
        });
        fireEvent.doubleClick(knob(name));

        expect(onParam.mock.calls).toEqual([[key, value]]);
    });

    it('prints and says each value with its unit', () => {
        renderSection({
            msegToFilter: 0.25,
            seqRate: 7.25,
            seqToPitch: -0.6,
            chaosAmount: 0.4,
            chaosSpeed: 1,
            oscDrift: 0.15,
            portamentoTime: 0.12,
        });
        const values = [
            ['MSEG to filter', '+25%', '+25%'],
            ['Step sequencer rate', '7.3 Hz', '7.25 Hz'],
            ['Step sequencer to pitch', '−60%', '−60%'],
            ['Chaos amount', '40%', '40%'],
            ['Chaos speed', '1.0×', '1×'],
            ['Oscillator drift', '15%', '15%'],
            ['Portamento time', '120 ms', '120 ms'],
        ] as const;

        for (const [name, printed, spoken] of values) {
            expect(screen.getByText(printed, { selector: 'span.font-mono' }), name).toBeInTheDocument();
            expect(knob(name)).toHaveAttribute('aria-valuetext', spoken);
        }
    });

    it.each([
        [0, 'Off', 'Off'],
        [0.001, 'Off', 'Off'],
        [0.002, '2 ms', '2 ms'],
        [0.999, '999 ms', '999 ms'],
        [1.2, '1.20 s', '1.20 s'],
        [1.234, '1.23 s', '1.234 s'],
    ])('reads a glide time of %s as %s', (portamentoTime, printed, spoken) => {
        renderSection({ portamentoTime });

        expect(screen.getByText(printed, { selector: 'span.font-mono' })).toBeInTheDocument();
        expect(knob('Portamento time')).toHaveAttribute('aria-valuetext', spoken);
    });
});

describe('ModulationSection, controls without effect', () => {
    const RATE = 'Rate has no effect while Pitch is at 0%.';
    const SPEED = 'Speed has no effect while Amount is at 0%.';

    it.each([0, 0.001, -0.001])('explains Rate with Pitch at %s', (seqToPitch) => {
        renderSection({ seqToPitch });

        expect(knob('Step sequencer rate')).toHaveAccessibleDescription(RATE);
    });

    it.each([0.002, -0.002])('says nothing about Rate with Pitch at %s', (seqToPitch) => {
        renderSection({ seqToPitch });

        expect(knob('Step sequencer rate')).not.toHaveAttribute('aria-describedby');
    });

    it.each([0, 0.001])('explains Speed with Amount at %s', (chaosAmount) => {
        renderSection({ chaosAmount });

        expect(knob('Chaos speed')).toHaveAccessibleDescription(SPEED);
    });

    it('says nothing about Speed with Amount at 0.002', () => {
        renderSection({ chaosAmount: 0.002 });

        expect(knob('Chaos speed')).not.toHaveAttribute('aria-describedby');
    });

    it('keeps a knob without effect adjustable', () => {
        const onParam = renderSection({ seqToPitch: 0, chaosAmount: 0 });
        press('Step sequencer rate', 'ArrowUp');
        press('Chaos speed', 'ArrowUp');

        expect(onParam.mock.calls.map(([key]) => key)).toEqual(['seqRate', 'seqRate', 'chaosSpeed', 'chaosSpeed']);
    });

    it.each([0, 0.001])('explains the glide keys with Time at %s, and still sets them', (portamentoTime) => {
        const onParam = renderSection({ portamentoTime });

        for (const name of ['Always', 'Legato']) {
            expect(modeKey(name)).toHaveAccessibleDescription('Glide mode has no effect while Time is off.');
        }
        expect(modeKey('Always').firstElementChild).toHaveClass('text-text-tertiary');
        fireEvent.click(modeKey('Legato'));
        expect(onParam.mock.calls).toEqual([['portamentoMode', 1]]);
    });

    it('presses the key of the mode the engine plays and writes the other', () => {
        const onParam = renderSection({ portamentoTime: 0.1, portamentoMode: 1 });

        expect(modeKey('Legato')).toHaveAttribute('aria-pressed', 'true');
        expect(modeKey('Always')).toHaveAttribute('aria-pressed', 'false');
        expect(modeKey('Always')).not.toHaveAttribute('aria-describedby');
        fireEvent.click(modeKey('Always'));
        expect(onParam.mock.calls).toEqual([['portamentoMode', 0]]);
    });
});

describe('ModulationSection pictures', () => {
    const CONTOUR = /^Contour:/u;
    const STEPS = /^Steps:/u;

    it('names what each picture shows, with the length of one pass', () => {
        renderSection({ msegToFilter: 0.5, seqToPitch: 0.5, seqRate: 4 });

        expect(picture(CONTOUR)).toHaveAccessibleName(
            'Contour: rises to 100% in 10 ms, falls to 70% in 200 ms, holds while the key is down, falls to 0% in 300 ms'
        );
        expect(picture(STEPS)).toHaveAccessibleName('Steps: eight steps alternating +60% and −60%, one pass in 2.0 s');
        for (const label of ['10 ms', '200 ms', 'Held', '300 ms', '2.0 s']) {
            expect(screen.getByText(label)).toBeInTheDocument();
        }
    });

    it('keeps each drawing 1px free of the display’s edge at its sides, and whole above and below', () => {
        renderSection();

        // The steps end 1px inside by a clip; the contour's margin keeps it further in than that.
        expect(picture(STEPS)).toHaveClass('[clip-path:inset(-4px_1px)]');
        expect(Number.parseFloat(picture(CONTOUR).style.left)).toBeGreaterThanOrEqual(1);
    });

    it('gives the pictures no control to work', () => {
        renderSection();

        for (const name of [CONTOUR, STEPS]) {
            expect(picture(name).closest('[data-modulation-picture]')!.querySelector('button, [tabindex]')).toBeNull();
        }
    });

    it('stands the contour and its times 12px in from the sides, as the Envelopes picture stands', () => {
        renderSection();
        const curve = picture(CONTOUR);
        const times = screen.getByText('10 ms').parentElement!;

        expect(curve.style.left).toBe('12px');
        expect(curve.style.width).toBe('calc(100% - 24px)');
        // A clip would cut the end of a curve that starts inside the display.
        expect(curve).not.toHaveClass('[clip-path:inset(-4px_1px)]');
        expect(times.style.left).toBe('12px');
        expect(times.style.right).toBe('12px');
    });

    it('runs the steps from one side of the picture to the other', () => {
        renderSection();
        const curve = picture(STEPS);

        expect(curve).toHaveClass('left-0', 'w-full');
        expect(curve.getAttribute('style')).toBeNull();
    });

    it.each([
        [0, false],
        [0.001, false],
        [-0.001, false],
        [0.002, true],
        [-0.002, true],
    ])('colours the contour for a Filter amount of %s', (msegToFilter, live) => {
        renderSection({ msegToFilter });

        expect(curveOf(CONTOUR)).toHaveClass(live ? 'stroke-device-fermenter' : 'stroke-screen-reference');
        expect(picture(CONTOUR).getAttribute('aria-label')?.includes('No effect while Filter is at 0%')).toBe(!live);
    });

    it.each([
        [0, false],
        [0.001, false],
        [0.002, true],
        [-0.002, true],
    ])('colours the steps for a Pitch amount of %s', (seqToPitch, live) => {
        renderSection({ seqToPitch });

        expect(curveOf(STEPS)).toHaveClass(live ? 'stroke-device-fermenter' : 'stroke-screen-reference');
        expect(picture(STEPS).getAttribute('aria-label')?.includes('No effect while Pitch is at 0%')).toBe(!live);
    });
});
