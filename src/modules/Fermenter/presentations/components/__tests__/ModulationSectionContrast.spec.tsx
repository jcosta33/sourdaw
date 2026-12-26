/**
 * The Modulation tab's text and marks, measured from the classes it renders and the shipped tokens: the pictures'
 * on the screen's ground, the controls' on both ends of the faceplate's gradient and on the chosen key's fill.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { tintOver } from '../../../__tests__/tintOver';
import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { ModulationSection } from '../ModulationSection';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];
/** Just under the faintest the grid line stands on a screen today (1.101, dark); a line lost in the screen is 1. */
const GRID_LINE_FLOOR = 1.1;

const LIVE = { msegToFilter: 0.5, seqToPitch: 0.5, chaosAmount: 0.5, portamentoTime: 0.1, portamentoMode: 1 };
const DIMMED = { msegToFilter: 0, seqToPitch: 0, chaosAmount: 0, portamentoTime: 0, portamentoMode: 1 };

function renderSection(patch: Partial<FermenterPatch>): void {
    render(<ModulationSection patch={{ ...DEFAULT_PATCH, ...patch }} onParam={vi.fn()} />, {
        wrapper: TooltipProvider,
    });
}

const color = (theme: Theme, token: string) => readThemeToken(theme, `--color-${token}`);
const plates = (theme: Theme): string[] => PLATE_ENDS.map((end) => readThemeToken(theme, end));
const chosenPlates = (theme: Theme): string[] =>
    plates(theme).map((plate) => tintOver(theme, '--color-choice-fill', plate));

/** A fade on the element or above it would change what is seen without changing the measured colour. */
function expectUnfaded(element: Element): void {
    for (let node: Element | null = element; node; node = node.parentElement) {
        expect(Array.from(node.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
        expect(node.getAttribute('style') ?? '').not.toContain('opacity');
    }
}

/**
 * Holds the element to `token` as its text colour, by its own class and unfaded, and reads that colour on
 * whichever of the grounds it reads worst on.
 */
function lowestContrast(element: Element, theme: Theme, token: string, grounds: readonly string[]): number {
    expect(element).toHaveClass(`text-${token}`);
    expectUnfaded(element);
    return Math.min(...grounds.map((ground) => contrastRatio(color(theme, token), ground)));
}

/** The name and the value printed under a knob. */
function knobLines(accessibleName: string): Element[] {
    const knob = screen.getByRole('slider', { name: accessibleName }).closest('[data-slot="device-knob"]')!;
    return Array.from(knob.querySelectorAll(':scope > span'));
}

const modeKey = (name: string) =>
    within(screen.getByRole('group', { name: 'Glide mode' })).getByRole('button', { name });

describe.each(THEMES)('Modulation tab contrast in the %s theme', (theme) => {
    it.each([
        ['live', LIVE, 'text-primary'],
        ['dimmed', DIMMED, 'text-tertiary'],
    ])('keeps the group names, knob names and values at 4.5:1, %s', (_state, patch, reasonValue) => {
        renderSection(patch);
        const headings = screen.getAllByRole('heading');

        expect(headings.map((heading) => heading.textContent)).toEqual(['Contour', 'Steps', 'Chaos', 'Glide']);
        for (const heading of headings) {
            expect(lowestContrast(heading, theme, 'text-primary', plates(theme))).toBeGreaterThanOrEqual(4.5);
        }
        const values = [
            ['MSEG to filter', 'text-primary'],
            ['Step sequencer rate', reasonValue],
            ['Step sequencer to pitch', 'text-primary'],
            ['Chaos amount', 'text-primary'],
            ['Chaos speed', reasonValue],
            ['Oscillator drift', 'text-primary'],
            ['Portamento time', 'text-primary'],
        ] as const;
        for (const [knob, valueToken] of values) {
            const [name, value] = knobLines(knob);
            expect(lowestContrast(name!, theme, 'text-tertiary', plates(theme)), knob).toBeGreaterThanOrEqual(4.5);
            expect(lowestContrast(value!, theme, valueToken, plates(theme)), knob).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the glide keys at 4.5:1, chosen and not', () => {
        renderSection(LIVE);

        const chosen = lowestContrast(modeKey('Legato'), theme, 'choice', chosenPlates(theme));
        const unchosen = lowestContrast(modeKey('Always'), theme, 'choice-idle', plates(theme));

        expect(chosen, 'chosen key').toBeGreaterThanOrEqual(4.5);
        expect(unchosen, 'unchosen key').toBeGreaterThanOrEqual(4.5);
    });

    it('keeps the glide keys at 4.5:1 while Time is off', () => {
        renderSection(DIMMED);

        const legatoWord = modeKey('Legato').firstElementChild!;
        const chosen = lowestContrast(legatoWord, theme, 'text-tertiary', chosenPlates(theme));
        const unchosen = lowestContrast(modeKey('Always'), theme, 'choice-idle', plates(theme));

        expect(chosen, 'chosen key').toBeGreaterThanOrEqual(4.5);
        expect(unchosen, 'unchosen key').toBeGreaterThanOrEqual(4.5);
    });

    it('keeps the words on the pictures at 4.5:1', () => {
        renderSection(LIVE);
        const ground = [color(theme, 'screen')];

        for (const title of ['Contour', 'Steps']) {
            const word = screen.getByText(title, { selector: '[data-modulation-picture] > span' });
            expect(word.parentElement).toHaveClass('daw-screen');
            expect(lowestContrast(word, theme, 'device-fermenter', ground), title).toBeGreaterThanOrEqual(4.5);
        }
        // The four segment times share one row, which carries their colour.
        const times = screen.getByText('10 ms').parentElement!;
        expect(times).toHaveTextContent('10 ms200 msHeld300 ms');
        const glide = screen.getByText('2.0 s');
        expect(lowestContrast(times, theme, 'screen-label', ground), 'segment times').toBeGreaterThanOrEqual(4.5);
        expect(lowestContrast(glide, theme, 'screen-label', ground), 'glide time').toBeGreaterThanOrEqual(4.5);
    });

    it.each([
        ['live', LIVE, 'device-fermenter'],
        ['reference', DIMMED, 'screen-reference'],
    ])('draws both curves at 3:1 on the screen, %s', (_state, patch, token) => {
        renderSection(patch);
        const curves = Array.from(document.querySelectorAll('[data-modulation-picture] [data-curve]'));

        expect(curves).toHaveLength(2);
        for (const curve of curves) {
            expect(curve).toHaveClass(`stroke-${token}`);
            expectUnfaded(curve);
        }
        expect(contrastRatio(color(theme, token), color(theme, 'screen'))).toBeGreaterThanOrEqual(3);
    });

    it('draws the line at zero as a grid line, quieter than either curve', () => {
        renderSection(LIVE);
        const screenGround = color(theme, 'screen');
        const gridLine = tintOver(theme, '--color-screen-grid', screenGround);

        expect(document.querySelector('[data-zero]')).toHaveClass('stroke-screen-grid');
        expect(contrastRatio(gridLine, screenGround)).toBeGreaterThanOrEqual(GRID_LINE_FLOOR);
        for (const curve of ['device-fermenter', 'screen-reference']) {
            expect(contrastRatio(gridLine, screenGround), curve).toBeLessThan(
                contrastRatio(color(theme, curve), screenGround)
            );
        }
    });
});
