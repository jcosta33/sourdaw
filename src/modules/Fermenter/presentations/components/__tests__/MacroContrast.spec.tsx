/**
 * The macro column's text and marks, measured from the classes the parts render and the shipped tokens.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { contrastRatio, mix, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { DEFAULT_PATCH, MACRO_LABELS } from '../../../models/FermenterPatch';
import { MacroRig } from '../MacroRig';

const PLATE_ENDS = ['--surface-plate-top', '--surface-base'];
const COLOR_CLASS = /^text-(accent-lavender|screen-label|text-primary|text-tertiary)$/u;
const TEXT_SIZE_OR_ALIGN = /^text-(xs|sm|left|right|center|\[[\d.]+px\])$/u;

function isTextColor(className: string): boolean {
    return className.startsWith('text-') && !TEXT_SIZE_OR_ALIGN.test(className);
}

/** An `rgba` tint token over an opaque ground. */
function over(theme: Theme, token: string, ground: string): string {
    const [red = 0, green = 0, blue = 0, alpha = 1] = (readThemeToken(theme, token).match(/[\d.]+/gu) ?? []).map(
        Number
    );
    const hex = [red, green, blue].map((channel) => channel.toString(16).padStart(2, '0')).join('');
    return mix(`#${hex}`, ground, alpha);
}

/** The display, and the display under the chosen and pointed-at row fills. */
function screenGrounds(theme: Theme): { plain: string; chosen: string; hovered: string } {
    const plain = readThemeToken(theme, '--color-screen');
    return {
        plain,
        chosen: over(theme, '--color-choice-fill', plain),
        hovered: over(theme, '--color-choice-fill-hover', plain),
    };
}

/** The faceplate at both ends of its gradient, bare and under the chosen macro's fill. */
function plateGrounds(theme: Theme): string[] {
    return PLATE_ENDS.flatMap((end) => {
        const plate = readThemeToken(theme, end);
        return [plate, over(theme, '--color-choice-fill', plate)];
    });
}

const LIGHT_ONLY = '[:root.light_&]:';

/** An element's classes as one theme paints them: in light, a light-only class comes first, over the plain one. */
function paintedClasses(element: Element, theme: Theme): string[] {
    const classes = Array.from(element.classList);
    if (theme !== 'light') {
        return classes;
    }
    const lightOnly = classes
        .filter((name) => name.startsWith(LIGHT_ONLY))
        .map((name) => name.slice(LIGHT_ONLY.length));
    return [...lightOnly, ...classes];
}

/**
 * The text colour an element renders in: its own class, or the nearest ancestor's. A colour or an opacity
 * this cannot measure fails instead of being passed over. A class under any other variant is some other state's.
 */
function textColor(element: Element, theme: Theme): string {
    let color: string | undefined;
    for (let node: Element | null = element; node; node = node.parentElement) {
        const classes = paintedClasses(node, theme);
        const unknown = classes.filter((name) => name.startsWith('opacity-'));
        if (!color) {
            unknown.push(...classes.filter((name) => isTextColor(name) && !COLOR_CLASS.test(name)));
        }
        if (unknown.length > 0) {
            throw new Error(`Cannot tell how "${unknown.join(' ')}" paints`);
        }
        const token = classes.map((name) => COLOR_CLASS.exec(name)?.[1]).find(Boolean);
        if (!color && token) {
            color = readThemeToken(theme, `--color-${token}`);
        }
    }
    if (!color) {
        throw new Error(`No text colour on or above "${element.className}"`);
    }
    return color;
}

/** Two rows, so that the display holds a chosen row and one that is not. */
function renderRig(): void {
    const first = DEFAULT_PATCH.macroMappings?.[0]?.targets ?? [];
    const second = DEFAULT_PATCH.macroMappings?.[3]?.targets[1];

    render(
        <MacroRig
            macros={DEFAULT_PATCH.macros}
            mappings={[{ targets: second ? [...first, second] : [...first] }]}
            chosenMacro={0}
            onChooseMacro={vi.fn()}
            onMacroChange={vi.fn()}
            onMappingsChange={vi.fn()}
        />
    );
}

/** The element's contrast on the ground it reads worst on. */
function lowestContrast(element: Element, theme: Theme, grounds: readonly string[]): number {
    return Math.min(...grounds.map((ground) => contrastRatio(textColor(element, theme), ground)));
}

describe.each(THEMES)('macro column contrast in the %s theme', (theme) => {
    it('keeps the amount, the names, the curve and the field labels at 4.5:1 on the display', () => {
        renderRig();
        const display = screen.getByRole('list').parentElement;
        if (!display) {
            throw new Error('The list has no display around it');
        }
        expect(display).toHaveClass('daw-screen');
        const [chosenRow, otherRow] = within(display).getAllByRole('listitem');
        if (!chosenRow || !otherRow) {
            throw new Error('The display does not hold two rows');
        }
        expect(within(chosenRow).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
        expect(chosenRow).toHaveClass('bg-choice-fill');
        expect(within(otherRow).getByRole('button')).toHaveAttribute('aria-pressed', 'false');
        expect(otherRow).toHaveClass('hover:bg-choice-fill-hover');
        expect(otherRow).not.toHaveClass('bg-choice-fill');

        const chosenTexts = [
            within(chosenRow).getByText('+5.9 kHz'),
            within(chosenRow).getByRole('combobox', { name: 'Target 1' }),
            within(chosenRow).getByRole('combobox', { name: 'Curve' }),
        ];
        const otherTexts = [
            within(otherRow).getByText('Dist Mix', { selector: 'span' }),
            within(otherRow).getByText(/^[+−]\d/u),
            within(otherRow).getByText('Linear', { selector: 'span' }),
        ];
        const fieldTexts = ['Center', 'Depth', 'Min', 'Max'].flatMap((name) => [
            screen.getByText(name, { selector: 'label' }),
            screen.getByRole('textbox', { name }),
        ]);
        for (const text of fieldTexts) {
            expect(text.closest('li'), text.outerHTML).toBeNull();
        }

        // Each text on the grounds it can stand on, and on no other.
        const { plain, chosen, hovered } = screenGrounds(theme);
        const placed = [
            { texts: chosenTexts, grounds: [chosen] },
            { texts: otherTexts, grounds: [plain, hovered] },
            { texts: fieldTexts, grounds: [plain] },
        ];
        for (const { texts, grounds } of placed) {
            for (const text of texts) {
                expect(lowestContrast(text, theme, grounds), text.outerHTML).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('keeps every macro name and the heading at 4.5:1 on the faceplate', () => {
        renderRig();

        const texts = [
            ...MACRO_LABELS.map((name) => screen.getByRole('button', { name })),
            screen.getByRole('heading', { name: 'Brightness moves' }),
        ];
        for (const text of texts) {
            expect(lowestContrast(text, theme, plateGrounds(theme)), text.outerHTML).toBeGreaterThanOrEqual(4.5);
        }
    });

    it('paints the chosen tile’s fill apart from the faceplate an unchosen tile stands on', () => {
        renderRig();
        const tile = (name: string) => screen.getByRole('button', { name }).closest('[data-macro-unit]');

        expect(tile('Brightness')).toHaveClass('bg-choice-fill');
        expect(tile('Motion')?.className).not.toMatch(/(^|\s)bg-/u);
        // Deliberately far below 3:1: the name's strength and `aria-pressed` carry the state, and the fill only
        // has to stay visible. The floor is just under the lowest figure of any theme, 1.127.
        for (const end of PLATE_ENDS) {
            const plate = readThemeToken(theme, end);
            expect(contrastRatio(over(theme, '--color-choice-fill', plate), plate), end).toBeGreaterThanOrEqual(1.12);
        }
    });

    it('keeps the lavender dash and knob arcs at 3:1 and marks the chosen tile with its fill alone', () => {
        renderRig();
        const lavender = readThemeToken(theme, '--color-accent-lavender');
        const dash = screen.getByRole('list').querySelector('.bg-accent-lavender');

        expect(dash).not.toBeNull();
        const macro = (name: string) => {
            const button = screen.getByRole('button', { name });
            return { button, tile: button.closest('[data-macro-unit]') };
        };
        const chosen = macro('Brightness');
        expect(chosen.button).toHaveAttribute('aria-pressed', 'true');
        expect(chosen.tile).toHaveClass('bg-choice-fill', 'daw-forced-on');
        for (const name of MACRO_LABELS.filter((label) => label !== 'Brightness')) {
            const { button, tile } = macro(name);
            expect(button).toHaveAttribute('aria-pressed', 'false');
            expect(tile).not.toHaveClass('bg-choice-fill');
            expect(tile).not.toHaveClass('daw-forced-on');
        }
        for (const name of MACRO_LABELS) {
            expect(macro(name).tile?.className, name).not.toContain('shadow-');
        }
        for (const name of MACRO_LABELS) {
            const dial = screen.getByRole('slider', { name }).querySelector<HTMLElement>('[style*="conic-gradient"]');
            expect(dial?.style.background, name).toContain('var(--color-accent-lavender)');
        }
        for (const ground of [...Object.values(screenGrounds(theme)), ...plateGrounds(theme)]) {
            expect(contrastRatio(lavender, ground), ground).toBeGreaterThanOrEqual(3);
        }
    });
});
