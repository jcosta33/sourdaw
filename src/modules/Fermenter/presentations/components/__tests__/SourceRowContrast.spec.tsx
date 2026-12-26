/**
 * The Source, Unison and Noise row's text and marks, measured from the classes the row renders and the shipped
 * tokens, on both ends of the faceplate's gradient.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { SourceRow } from '../SourceRow';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];
const COLOR_CLASS = /^text-(text-primary|text-tertiary|choice|choice-idle)$/u;
const NOT_A_COLOR = /^text-(xs|\[\d+(\.\d+)?px\]|left|center|right)$/u;
/** Variants that paint only while a part is pointed at, held, focused, unavailable or in forced colours. */
const WHILE_IN_USE = /^(hover|active|focus|focus-visible|disabled|forced-colors):/u;

/** An `rgba` tint token over an opaque ground. */
function over(theme: Theme, token: string, ground: string): string {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (readThemeToken(theme, token).match(/[\d.]+/gu) ?? []).map(
        Number
    );
    const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
    return mix(`#${hex}`, ground, alpha);
}

const plates = (theme: Theme): string[] => PLATE_ENDS.map((end) => readThemeToken(theme, end));

/**
 * The text colour an element renders in: its own class, or the nearest ancestor's. A text colour or an opacity
 * that is not known here would change what is seen without changing the figure, so either one fails.
 */
function textColor(element: Element, theme: Theme): string {
    let color: string | undefined;
    for (let node: Element | null = element; node; node = node.parentElement) {
        expect(node.getAttribute('style') ?? '', 'no inline colour or fade').not.toMatch(
            /(^|;)\s*(color|opacity)\s*:/u
        );
        for (const name of Array.from(node.classList)) {
            if (WHILE_IN_USE.test(name)) {
                continue;
            }
            const bare = name.slice(name.lastIndexOf(':') + 1);
            if (bare.startsWith('opacity-')) {
                throw new Error(`Unmeasured opacity "${name}" on or above "${element.textContent}"`);
            }
            if (!bare.startsWith('text-') || NOT_A_COLOR.test(bare)) {
                continue;
            }
            const token = COLOR_CLASS.exec(name)?.[1];
            if (!token) {
                throw new Error(`Unknown text colour "${name}" on or above "${element.textContent}"`);
            }
            color ??= readThemeToken(theme, `--color-${token}`);
        }
    }
    if (color === undefined) {
        throw new Error(`No text colour on or above "${element.textContent}"`);
    }
    return color;
}

/** The element's text on whichever of the grounds it reads worst on. */
function lowestContrast(element: Element, theme: Theme, grounds: readonly string[]): number {
    return Math.min(...grounds.map((ground) => contrastRatio(textColor(element, theme), ground)));
}

function renderRow(patch: Partial<FermenterPatch>): void {
    render(<SourceRow patch={{ ...DEFAULT_PATCH, ...patch }} onParam={vi.fn()} />);
}

describe.each(THEMES)('Source, Unison and Noise contrast in the %s theme', (theme) => {
    it.each([
        ['live', { oscEngine: 1, oscWaveform: 2 }],
        ['dimmed', { oscEngine: 0 }],
    ])('keeps group names, knob names and values at 4.5:1 with Width %s', (_state, patch) => {
        renderRow(patch);

        const texts = [
            ...['Source', 'Unison', 'Noise'].map((name) => screen.getByText(name, { selector: 'h3' })),
            ...['Coarse', 'Fine', 'Width', 'Voices', 'Detune', 'Spread'].map((name) =>
                screen.getByText(name, { selector: '[data-slot="device-knob"] > span' })
            ),
            ...['80%', '0 st', '0 ct', '50%', '1', '15 ct', '70%'].map((text) => screen.getByText(text)),
            // Both knobs print "Level", and the noise knob's value is the only 0%.
            ...['Source', 'Noise'].map((name) => within(screen.getByRole('group', { name })).getByText('Level')),
            within(screen.getByRole('group', { name: 'Noise' })).getByText('0%'),
        ];
        for (const text of texts) {
            expect(lowestContrast(text, theme, plates(theme)), text.textContent ?? '').toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the noise colour keys at 4.5:1, chosen and not', () => {
        renderRow({ noiseColor: 1 });
        const keys = within(screen.getByRole('group', { name: 'Noise colour' }));
        const chosen = plates(theme).map((plate) => over(theme, '--color-choice-fill', plate));

        const pink = keys.getByRole('button', { name: 'Pink' });
        const white = keys.getByRole('button', { name: 'White' });
        expect(lowestContrast(pink, theme, chosen), 'chosen key').toBeGreaterThanOrEqual(4.5);
        expect(lowestContrast(white, theme, plates(theme)), 'unchosen key').toBeGreaterThanOrEqual(4.5);
    });

    it.each([
        ['FM with Depth dimmed', { oscEngine: 2, fmAlgorithm: 3 }, 10],
        ['String', { oscEngine: 3 }, 2],
        ['Granular', { oscEngine: 4 }, 6],
        ['Additive with Tilt and Odd dimmed', { oscEngine: 5, additivePartials: 1 }, 4],
        ['Sampler', { oscEngine: 6 }, 2],
    ])('keeps the group names, knob names and values of %s at 4.5:1', (_state, patch, engineKnobs) => {
        renderRow(patch);

        const lines = Array.from(document.querySelectorAll('[data-slot="device-knob"] > span'));
        // Each knob prints a name and a value: Source's four, Noise's one and the engine's.
        expect(lines).toHaveLength((5 + engineKnobs) * 2);
        const algorithm = screen.queryByText('Algorithm');
        const texts = [...screen.getAllByRole('heading'), ...lines];
        if (algorithm) {
            texts.push(algorithm);
        }
        for (const text of texts) {
            expect(lowestContrast(text, theme, plates(theme)), text.textContent ?? '').toBeGreaterThanOrEqual(4.5);
        }
    });

    it('keeps the play mode keys at 4.5:1, chosen and not', () => {
        renderRow({ oscEngine: 6, samplerMode: 2 });
        const keys = within(screen.getByRole('group', { name: 'Play mode' }));
        const chosen = plates(theme).map((plate) => over(theme, '--color-choice-fill', plate));

        const pingPong = keys.getByRole('button', { name: 'Ping-pong' });
        const loop = keys.getByRole('button', { name: 'Loop' });
        expect(lowestContrast(pingPong, theme, chosen), 'chosen key').toBeGreaterThanOrEqual(4.5);
        expect(lowestContrast(loop, theme, plates(theme)), 'unchosen key').toBeGreaterThanOrEqual(4.5);
    });

    it('draws a live value arc at 3:1 on the faceplate', () => {
        renderRow({ oscEngine: 1, oscWaveform: 2 });
        const dial = screen.getByRole('slider', { name: 'Pulse width' }).querySelector('.rounded-full');
        expect(dial?.getAttribute('style')).toContain('var(--color-device-fermenter)');

        const arc = readThemeToken(theme, '--color-device-fermenter');
        for (const plate of plates(theme)) {
            expect(contrastRatio(arc, plate), plate).toBeGreaterThanOrEqual(3);
        }
    });
});
