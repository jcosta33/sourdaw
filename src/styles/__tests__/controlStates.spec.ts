/**
 * Which states of a control stay visible: on and off under forced colours, and held and on over hover.
 * The grooves that part a surface stay visible under forced colours too.
 *
 * Both depend on what Tailwind emits for a utility under a variant, so this compiles `main.css` with the
 * installed Tailwind and reads the rules.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { stylesheetRules } from '../testing/mainStylesheetRules';

// Every class that draws a control as on or held.
const onClasses = [
    'daw-key-on',
    'aria-pressed:daw-key-on',
    'aria-selected:daw-key-on',
    'daw-brass-pressed',
    'active:daw-brass-pressed',
    'data-[active=true]:daw-brass-pressed',
    'enabled:aria-pressed:daw-brass-pressed',
];

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const thumbRings = ['group-hover/thumb:ring-accent-cyan/25', 'group-focus-visible/thumb:ring-ring'] as const;

// What a control uses to drop its browser outline, and what brings one back for keyboard focus.
const outlineDroppers = ['outline-none', 'focus:outline-none'] as const;
const focusOutlines = [
    'focus-visible:outline-hidden',
    'group-focus-visible:outline-hidden',
    'group-focus-visible/thumb:outline-hidden',
] as const;

const css = compiler.build([
    ...onClasses,
    'daw-forced-on',
    'hover:daw-brass-hover',
    ...thumbRings,
    ...outlineDroppers,
    ...focusOutlines,
    'daw-knob-cap',
    'daw-brass',
    'daw-groove-x',
    'daw-groove-y',
]);

function positionOf(className: string): number {
    const escaped = `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)}`;
    // A variant's condition follows the class (`:active`, `[aria-pressed="true"]`), or closes around a group's.
    const literal = escaped.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const position = css.search(new RegExp(`${literal}(?=[\\s:\\[{)])`, 'u'));
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

/** The whole rule emitted for the class, with everything nested in it. */
function ruleOf(className: string): string {
    const start = positionOf(className);
    let depth = 0;
    for (let index = css.indexOf('{', start); index < css.length; index += 1) {
        depth += css[index] === '{' ? 1 : 0;
        depth -= css[index] === '}' ? 1 : 0;
        if (depth === 0) {
            return css.slice(start, index + 1);
        }
    }
    throw new Error(`The rule for ${className} does not close`);
}

describe('control states', () => {
    // Forced colours drop the lamp, the line, the glow and every shadow, which is all that tells on from off.
    // The border's colour alone would leave the state to colour, so the foot is thicker too.
    it.each(onClasses)('gives %s a thick Highlight foot under forced colours', (className) => {
        const forced = /@media \(forced-colors: active\) \{([^{}]*)\}/u.exec(ruleOf(className))?.[1];

        expect(forced).toMatch(/(?:border-color:|border: 1px solid) Highlight;/u);
        // After the shorthand, which would put the foot back to 1px.
        expect(forced).toMatch(/Highlight;\s*border-bottom: 3px solid Highlight;/u);
    });

    // The foot is drawn over the item's bottom, so the item's own border keeps its width and no other item changes.
    it('draws the selected foot as an absolute bar over the item under forced colours', () => {
        const foot = stylesheetRules().find(
            ({ selector, conditional }) =>
                selector === '.daw-forced-on::after' && conditional.some((prelude) => prelude.includes('forced-colors'))
        );
        const declared = (property: string): string | undefined =>
            foot?.declarations.find((declaration) => declaration.property === property)?.value;

        expect(declared('position')).toBe('absolute');
        expect(declared('bottom')).toBe('0');
        expect(declared('height')).toBe('3px');
        expect(declared('background-color')).toBe('Highlight');
    });

    // The foot is absolutely positioned, so the chosen row must be its containing block under forced colours.
    it('makes the chosen row the containing block of its foot under forced colours', () => {
        expect(css).toMatch(/@media \(forced-colors: active\) \{\s*\.daw-forced-on \{\s*position: relative;/u);
    });

    // A groove is drawn by its gradient alone, in colours that can match the forced Canvas.
    it.each(['daw-groove-x', 'daw-groove-y'])('draws %s as a CanvasText line under forced colours', (className) => {
        expect(ruleOf(className)).toMatch(/@media \(forced-colors: active\) \{\s*background: CanvasText;\s*\}/u);
    });

    it.each(focusOutlines)('lets %s outline a control under forced colours', (className) => {
        expect(ruleOf(className)).toMatch(/@media \(forced-colors: active\) \{[^{}]*outline: 2px solid transparent;/u);
    });

    // The caps of the fader and the slider drop no outline of their own, so only the control's own class competes.
    it.each(outlineDroppers)('lets the keyboard outline win over %s on the same element', (dropper) => {
        expect(positionOf('focus-visible:outline-hidden')).toBeGreaterThan(positionOf(dropper));
    });

    it("lets the slider thumb's focus ring win over its hover ring", () => {
        const [hover, focus] = thumbRings;

        expect(positionOf(focus)).toBeGreaterThan(positionOf(hover));
    });

    it.each([
        'active:daw-brass-pressed',
        'data-[active=true]:daw-brass-pressed',
        'enabled:aria-pressed:daw-brass-pressed',
    ])('lets %s win over the brass hover', (className) => {
        expect(positionOf(className)).toBeGreaterThan(positionOf('hover:daw-brass-hover'));
    });
});

// The main key draws no border of its own, and forced colours drop its ring and fill.
describe('main key under forced colours', () => {
    it('gives the resting brass a border', () => {
        const forced = /@media \(forced-colors: active\) \{([^{}]*)\}/u.exec(ruleOf('daw-brass'))?.[1];

        expect(forced).toContain('border: 1px solid ButtonBorder;');
    });
});

// Forced colours drop the lamp's colour, socket and glow, so off and on differ by shape.
describe('lamp under forced colours', () => {
    it('draws a hollow ring while off and a filled dot while on', () => {
        const forced = stylesheetRules()
            .filter(({ selector, conditional }) => selector.includes('.daw-lamp') && conditional.length > 0)
            .map(({ selector, declarations }) => ({
                lit: selector.includes("aria-pressed='true'"),
                paints: declarations.map(({ property, value }) => `${property}: ${value}`),
            }));

        expect(forced).toEqual([
            { lit: false, paints: ['border: 1px solid CanvasText', 'background-color: Canvas'] },
            { lit: true, paints: ['border-color: Highlight', 'background-color: Highlight'] },
        ]);
    });
});

/** The body of every forced-colours block as `main.css` writes it, nested rules included. */
function forcedBlocks(): string[] {
    const source = readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    return Array.from(source.matchAll(/@media \(forced-colors: active\) \{/gu), (match) => {
        const start = match.index + match[0].length;
        let depth = 1;
        let end = start;
        while (depth > 0 && end < source.length) {
            depth += source[end] === '{' ? 1 : 0;
            depth -= source[end] === '}' ? 1 : 0;
            end += 1;
        }
        return source.slice(start, end - 1);
    });
}

// A browser forces `background-image` to none for anything but a file, so a gradient draws no mark there.
describe('marks under forced colours', () => {
    it('paints none of them with a gradient', () => {
        expect(forcedBlocks().length).toBeGreaterThan(0);
        expect(forcedBlocks().filter((block) => block.includes('gradient('))).toEqual([]);
    });

    // A block that only recolours a gradient drawn outside it has to keep that gradient.
    it('keeps the gradient wherever a block only hands it a system colour', () => {
        const recolouring = forcedBlocks().filter((block) => /(?:^|[{;\s])--[\w-]+:\s*CanvasText/u.test(block));

        expect(recolouring.length).toBeGreaterThan(0);
        expect(recolouring.filter((block) => !block.includes('forced-color-adjust: none;'))).toEqual([]);
    });
});

// Forced colours drop the gradients and shadows that are all there is of a knob.
describe('knob under forced colours', () => {
    it('draws the cap with a border', () => {
        const forced = /@media \(forced-colors: active\) \{([^{}]*)\}/u.exec(ruleOf('daw-knob-cap'))?.[1];

        expect(forced).toContain('border: 1px solid CanvasText;');
    });
});
