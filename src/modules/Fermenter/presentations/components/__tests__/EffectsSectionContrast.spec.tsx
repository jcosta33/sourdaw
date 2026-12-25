/**
 * The Effects tab's text and lines, measured from the classes it renders and the shipped tokens: the picture's
 * on the screen's ground, the controls' on both ends of the faceplate's gradient and on the chosen key's fill.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { tintOver } from '../../../__tests__/tintOver';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { EffectsSection } from '../EffectsSection';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];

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

/** The element's text colour is `token`, by its own class, and that colour reads at 4.5:1 on each ground. */
function expectReadable(element: Element, theme: Theme, token: string, grounds: readonly string[]): void {
    expect(element).toHaveClass(`text-${token}`);
    expectUnfaded(element);
    for (const ground of grounds) {
        expect(contrastRatio(color(theme, token), ground), `${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
}

/** Delay and chorus on, the rest off, so that the chain shows both states. */
function renderSection(): void {
    render(<EffectsSection {...DEFAULT_PATCH} delayMix={0.3} chorusMix={0.5} onParam={vi.fn()} />);
}

const chainKey = (effect: string) => screen.getByRole('button', { name: new RegExp(`^${effect},`, 'u') });

/** The name and the value printed under a knob. */
function knobLines(accessibleName: string): Element[] {
    const knob = screen.getByRole('slider', { name: accessibleName }).closest('[data-slot="device-knob"]')!;
    return Array.from(knob.querySelectorAll(':scope > span'));
}

describe.each(THEMES)('Effects tab contrast in the %s theme', (theme) => {
    it.each([
        ['chosen, off', 'Distortion', 'Off', 'choice', 'text-tertiary'],
        ['not chosen, on', 'Chorus', '50%', 'choice-idle', 'text-primary'],
        ['not chosen, off', 'Compressor', 'Off', 'choice-idle', 'text-tertiary'],
    ])('keeps a key’s name and state at 4.5:1, %s', (_case, effect, state, nameToken, stateToken) => {
        renderSection();
        const key = chainKey(effect);
        const grounds = nameToken === 'choice' ? chosenPlates(theme) : plates(theme);

        expectReadable(key, theme, nameToken, grounds);
        expectUnfaded(within(key).getByText(effect));
        expectReadable(within(key).getByText(state), theme, stateToken, grounds);
    });

    it('keeps a chosen effect that is on at 4.5:1', () => {
        renderSection();
        fireEvent.click(chainKey('Delay'));

        expectReadable(within(chainKey('Delay')).getByText('30%'), theme, 'text-primary', chosenPlates(theme));
    });

    it.each([
        ['Voice', ['Voice drive']],
        ['Distortion', ['Distortion drive', 'Distortion tone', 'Distortion mix']],
        [
            'Compressor',
            [
                'Compressor threshold',
                'Compressor ratio',
                'Compressor attack',
                'Compressor release',
                'Compressor mix',
            ],
        ],
        ['Reverb', ['Reverb decay', 'Reverb mix']],
        ['Delay', ['Delay time', 'Delay feedback', 'Delay mix']],
        ['Chorus', ['Chorus rate', 'Chorus depth', 'Chorus mix']],
        ['Phaser', ['Phaser rate', 'Phaser depth', 'Phaser mix']],
        ['Output', ['Output width', 'Output master']],
        [
            'EQ',
            [
                'EQ low frequency',
                'EQ low gain',
                'EQ low Q',
                'EQ mid frequency',
                'EQ mid gain',
                'EQ mid Q',
                'EQ high frequency',
                'EQ high gain',
                'EQ high Q',
            ],
        ],
    ])('keeps the knob names and values of %s at 4.5:1', (effect, knobs) => {
        renderSection();
        fireEvent.click(chainKey(effect));

        for (const knob of knobs) {
            const [name, value] = knobLines(knob);
            expectReadable(name!, theme, 'text-tertiary', plates(theme));
            expectReadable(value!, theme, 'text-primary', plates(theme));
        }
    });

    it('keeps the reverb type keys at 4.5:1, chosen and not', () => {
        renderSection();
        fireEvent.click(chainKey('Reverb'));

        expectReadable(screen.getByRole('button', { name: 'Plate' }), theme, 'choice', chosenPlates(theme));
        expectReadable(screen.getByRole('button', { name: 'FDN' }), theme, 'choice-idle', plates(theme));
    });

    it.each([
        ['Voice', ['Input']],
        ['Distortion', ['Input']],
        ['Compressor', ['Input, -60 to 0 dB']],
        ['Delay', ['500 ms', '1 s', '1.5 s']],
        ['Chorus', ['1 s', 'Right']],
        ['Phaser', ['100 Hz', '1 kHz', '10 kHz']],
        ['EQ', ['100 Hz', '1 kHz', '10 kHz', 'Off']],
    ])('keeps the words on the picture of %s at 4.5:1', (effect, labels) => {
        renderSection();
        fireEvent.click(chainKey(effect));
        const well = document.querySelector<HTMLElement>('[data-effect-display]')!;
        const ground = [color(theme, 'screen')];

        expect(well).toHaveClass('daw-screen');
        expectReadable(within(well).getByText(effect), theme, 'device-fermenter', ground);
        for (const label of labels) {
            expectReadable(within(well).getByText(label), theme, 'screen-label', ground);
        }
    });

    it('keeps the EQ bands’ headings at 4.5:1', () => {
        renderSection();
        fireEvent.click(chainKey('EQ'));

        for (const band of ['Low', 'Mid', 'High']) {
            expectReadable(screen.getByRole('heading', { name: band }), theme, 'text-primary', plates(theme));
        }
    });

    it('keeps the EQ handles’ names at 4.5:1 on the screen', () => {
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(180);
        renderSection();
        fireEvent.click(chainKey('EQ'));
        const well = document.querySelector<HTMLElement>('[data-effect-display]')!;

        // The dots share the sum line's colour, whose 3:1 the chorus's case measures.
        for (const band of ['Low', 'Mid', 'High']) {
            expectReadable(within(well).getByText(band), theme, 'screen-label', [color(theme, 'screen')]);
        }
        vi.restoreAllMocks();
    });

    it('keeps the chorus’s left name at 4.5:1 and both lines at 3:1 on the screen', () => {
        renderSection();
        fireEvent.click(chainKey('Chorus'));

        expectReadable(screen.getByText('Left'), theme, 'device-fermenter', [color(theme, 'screen')]);
        for (const line of ['device-fermenter', 'screen-reference']) {
            expect(contrastRatio(color(theme, line), color(theme, 'screen')), line).toBeGreaterThanOrEqual(3);
        }
    });
});
