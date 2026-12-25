/**
 * The Signal Flow tab's text and pictures, measured from the classes it renders and the shipped tokens, on the
 * screen it stands on, and on a stage under the pointer.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { tintOver } from '../../../__tests__/tintOver';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SignalFlowView } from '../SignalFlowView';

const color = (theme: Theme, token: string) => readThemeToken(theme, `--color-${token}`);
const restingGround = (theme: Theme): string[] => [color(theme, 'screen')];
/** The pointer lays the hover fill over the screen. */
const hoveredGround = (theme: Theme): string[] => [
    tintOver(theme, '--color-choice-fill-hover', color(theme, 'screen')),
];
const HOVER_CLASS = 'hover:bg-choice-fill-hover';

/** The token's ratio on each ground, and no fade above the text. The case asserts that the text wears the token. */
function expectReadable(element: Element, theme: Theme, token: string, on: readonly string[]): void {
    for (let node: Element | null = element; node; node = node.parentElement) {
        expect(Array.from(node.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
    }
    for (const ground of on) {
        expect(contrastRatio(color(theme, token), ground), `${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
}

/** Two layers, so that a line that says only its name and the sentence beside the chosen one both show. */
function renderFlow() {
    return render(
        <SignalFlowView patch={{ ...DEFAULT_PATCH, numLayers: 2, distMix: 0, delayMix: 0.5 }} onOpen={vi.fn()} />
    );
}

describe.each(THEMES)('Signal Flow contrast in the %s theme', (theme) => {
    it.each([
        ['on', /^Delay,/u, 'text-text-primary', 'text-primary'],
        ['off', /^Distortion,/u, 'text-screen-label', 'screen-label'],
    ])('keeps a stage that is %s at 4.5:1, at rest and under the pointer', (_case, name, className, token) => {
        renderFlow();
        const button = screen.getByRole('button', { name });

        expect(button).toHaveClass(HOVER_CLASS, className);
        expectReadable(button, theme, token, [...restingGround(theme), ...hoveredGround(theme)]);
    });

    it('keeps a stage’s settings at 4.5:1, at rest and under the pointer', () => {
        renderFlow();
        const detail = screen.getByText('375 ms, feedback 35%');

        expect(detail).toHaveClass('text-screen-label');
        expectReadable(detail, theme, 'screen-label', [...restingGround(theme), ...hoveredGround(theme)]);
    });

    it.each([
        ['Layer 1', 'text-text-primary', 'text-primary'],
        ['Patch settings may differ from individual layers', 'text-screen-label', 'screen-label'],
    ])('keeps “%s” at 4.5:1', (text, className, token) => {
        renderFlow();
        const line = screen.getByText(text);

        expect(line).toHaveClass(className);
        expectReadable(line, theme, token, restingGround(theme));
    });

    it('keeps the name of another layer at 4.5:1', () => {
        renderFlow();
        const name = screen.getByText('Layer 2');

        expect(name.parentElement).toHaveClass('text-screen-label');
        expectReadable(name, theme, 'screen-label', restingGround(theme));
    });

    it('fades no stage’s words, by any element from the text up to the tab', () => {
        renderFlow();
        const tab = screen.getByRole('group', { name: 'Signal flow' });
        const buttons = screen.getAllByRole('button');
        const texts = buttons.flatMap((button) => Array.from(button.querySelectorAll('span')));

        // The line of name and state, its two parts, the settings and the picture's room, in every stage.
        expect(texts).toHaveLength(buttons.length * 5);
        for (const text of texts) {
            for (let node: Element | null = text; node && node !== tab.parentElement; node = node.parentElement) {
                expect(Array.from(node.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
                expect(node).not.toHaveAttribute('style');
            }
        }
    });

    it('keeps the name of a chosen layer that does not play at 4.5:1', () => {
        render(<SignalFlowView patch={{ ...DEFAULT_PATCH, numLayers: 1, activeLayer: 2 }} onOpen={vi.fn()} />);
        const name = screen.getByText('Layer 3, not in use');

        expect(name).toHaveClass('text-screen-label');
        expectReadable(name, theme, 'screen-label', restingGround(theme));
    });

    it('keeps a picture’s lines, on and off, at 3:1 on the screen', () => {
        for (const token of ['device-fermenter', 'screen-reference']) {
            expect(contrastRatio(color(theme, token), color(theme, 'screen')), token).toBeGreaterThanOrEqual(3);
        }
    });

    it('keeps the lines between stages at 3:1', () => {
        const { container } = renderFlow();
        const way = Array.from(container.querySelectorAll('[data-flow-way]'));

        // The straight lengths are filled, the turns are borders: each wears the measured colour.
        expect(way.length).toBeGreaterThan(0);
        for (const line of way) {
            expect(line.getAttribute('class')).toMatch(/(?:^| )(?:bg|border)-screen-reference(?: |$)/u);
            expect(line.getAttribute('class')).toMatch(/forced-colors:(?:bg|border)-\[CanvasText\]/u);
        }
        expect(contrastRatio(color(theme, 'screen-reference'), color(theme, 'screen'))).toBeGreaterThanOrEqual(3);
    });
});
