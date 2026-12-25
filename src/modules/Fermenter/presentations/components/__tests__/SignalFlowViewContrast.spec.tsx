/**
 * The Signal Flow tab's text and lines, measured from the classes it renders and the shipped tokens, on both ends
 * of the faceplate's gradient, and on a stage's own ground at rest and under the pointer.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { tintOver } from '../../../__tests__/tintOver';
import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SignalFlowView } from '../SignalFlowView';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];

const color = (theme: Theme, token: string) => readThemeToken(theme, `--color-${token}`);
const plates = (theme: Theme): string[] => PLATE_ENDS.map((end) => readThemeToken(theme, end));
const restingStages = (theme: Theme): string[] =>
    plates(theme).map((plate) => tintOver(theme, '--color-choice-fill', plate));
/** The pointer lays the hover fill over the resting one. */
const hoveredStages = (theme: Theme): string[] =>
    restingStages(theme).map((ground) => tintOver(theme, '--color-choice-fill-hover', ground));
const HOVER_CLASS = 'hover:bg-[linear-gradient(var(--color-choice-fill-hover),var(--color-choice-fill-hover))]';

/** The token's ratio on each ground, and no fade above the text. The case asserts that the text wears the token. */
function expectReadable(element: Element, theme: Theme, token: string, on: readonly string[]): void {
    for (let node: Element | null = element; node; node = node.parentElement) {
        expect(Array.from(node.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
    }
    for (const ground of on) {
        expect(contrastRatio(color(theme, token), ground), `${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
}

/** Two layers, so that a line that says only its name and the sentence under the lines both show. */
function renderFlow() {
    return render(
        <SignalFlowView patch={{ ...DEFAULT_PATCH, numLayers: 2, distMix: 0, delayMix: 0.5 }} onOpen={vi.fn()} />
    );
}

describe.each(THEMES)('Signal Flow contrast in the %s theme', (theme) => {
    it.each([
        ['on', /^Delay,/u, 'text-primary'],
        ['off', /^Distortion,/u, 'text-tertiary'],
    ])('keeps a stage that is %s at 4.5:1, at rest and under the pointer', (_case, name, token) => {
        renderFlow();
        const button = screen.getByRole('button', { name });

        expect(button).toHaveClass('bg-choice-fill', HOVER_CLASS, `text-${token}`);
        expectReadable(button, theme, token, [...restingStages(theme), ...hoveredStages(theme)]);
    });

    it.each([
        ['Layer 1', 'text-primary'],
        ['Layer 2', 'text-tertiary'],
        ['Patch settings may differ from individual layers', 'text-tertiary'],
    ])('keeps “%s” at 4.5:1', (text, token) => {
        renderFlow();
        const line = screen.getByText(text);

        expect(line).toHaveClass(`text-${token}`);
        expectReadable(line, theme, token, plates(theme));
    });

    it('fades no stage’s name or state, by any element from the text up to the tab', () => {
        renderFlow();
        const tab = screen.getByRole('group', { name: 'Signal flow' });
        const buttons = screen.getAllByRole('button');
        const texts = buttons.flatMap((button) => Array.from(button.querySelectorAll('span')));

        expect(texts).toHaveLength(buttons.length * 2);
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

        expect(name).toHaveClass('text-text-tertiary');
        expectReadable(name, theme, 'text-tertiary', plates(theme));
    });

    it('keeps the lines between stages at 3:1', () => {
        const { container } = renderFlow();
        expect(container.querySelector('[data-flow-line]')).toHaveClass('bg-control-rail-edge');
        for (const plate of plates(theme)) {
            expect(contrastRatio(color(theme, 'control-rail-edge'), plate)).toBeGreaterThanOrEqual(3);
        }
    });
});
