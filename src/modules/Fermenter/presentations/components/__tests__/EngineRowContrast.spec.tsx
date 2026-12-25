/**
 * The layer keys' digits, measured from the classes the row renders and the shipped tokens, on both ends of the
 * faceplate's gradient.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { EngineRow } from '../EngineRow';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];
const LIGHT_VARIANT = '[:root.light_&]:';

/** A `color-mix` or `rgba` tint token as its hex and alpha. */
function tint(value: string): { hex: string; alpha: number } {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (value.match(/[\d.]+/gu) ?? []).map(Number);
    const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
    return { hex: `#${hex}`, alpha };
}

/** The colour class that wins in the theme: the light variant where there is one, else the plain class. */
function labelClass(element: Element, theme: Theme): { token: string; alpha: number } {
    const classes = Array.from(element.classList);
    const prefix = theme === 'light' && classes.some((name) => name.startsWith(LIGHT_VARIANT)) ? LIGHT_VARIANT : '';
    for (const name of classes) {
        let match: RegExpExecArray | null = null;
        if (name.startsWith(prefix)) {
            match = /^text-(choice|choice-idle|text-tertiary)(?:\/(\d+))?$/u.exec(name.slice(prefix.length));
        }
        if (match) {
            return { token: `--color-${match[1] ?? ''}`, alpha: Number(match[2] ?? '100') / 100 };
        }
    }
    throw new Error(`No label colour in "${element.className}"`);
}

function measure(element: Element, theme: Theme, ground: string): number {
    const { token, alpha } = labelClass(element, theme);
    return contrastRatio(mix(readThemeToken(theme, token), ground, alpha), ground);
}

/** The faceplate, and the faceplate under the chosen and pointed-at fills. */
function grounds(theme: Theme, fill: string | null): string[] {
    return PLATE_ENDS.map((end) => {
        const plate = readThemeToken(theme, end);
        if (fill === null) {
            return plate;
        }
        const { hex, alpha } = tint(readThemeToken(theme, fill));
        return mix(hex, plate, alpha);
    });
}

function renderRow(activeLayer: number): void {
    render(
        <EngineRow
            activeLayer={activeLayer}
            numLayers={2}
            engine={0}
            onLayerChange={vi.fn()}
            onEngineChange={vi.fn()}
        />
    );
}

function layerKey(number: number): HTMLElement {
    return within(screen.getByRole('group', { name: 'Layer' })).getByRole('button', { name: `Layer ${number}` });
}

describe.each(THEMES)('layer key digits in the %s theme', (theme) => {
    it.each([
        ['unchosen, at rest and pointed at', 0, [null, '--color-choice-fill-hover']],
        ['chosen', 2, ['--color-choice-fill']],
    ])('dims an unused key that is %s to between 3:1 and 3.5:1', (_state, activeLayer, fills) => {
        renderRow(activeLayer);
        const digit = within(layerKey(3)).getByText('3');

        for (const ground of fills.flatMap((fill) => grounds(theme, fill))) {
            const ratio = measure(digit, theme, ground);
            expect(ratio, ground).toBeGreaterThanOrEqual(3);
            expect(ratio, ground).toBeLessThanOrEqual(3.5);
        }
    });

    it('keeps a used idle key at 4.5:1 and clearly above an unused one', () => {
        renderRow(0);
        const used = layerKey(2);
        const unused = within(layerKey(3)).getByText('3');

        for (const ground of grounds(theme, null)) {
            expect(measure(used, theme, ground), ground).toBeGreaterThanOrEqual(4.5);
            expect(measure(used, theme, ground) / measure(unused, theme, ground), ground).toBeGreaterThan(1.3);
        }
    });
});
