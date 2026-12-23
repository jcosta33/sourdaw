/**
 * Which states of a control stay visible: on and off under forced colours, and held and on over hover.
 *
 * Both depend on what Tailwind emits for a utility under a variant, so this compiles `main.css` with the
 * installed Tailwind and reads the rules.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

// Every class that draws a control as on or held.
const onClasses = [
    'daw-key-on',
    'aria-pressed:daw-key-on',
    'daw-key-on-line',
    'aria-selected:daw-key-on-line',
    'daw-brass-pressed',
    'active:daw-brass-pressed',
    'data-[active=true]:daw-brass-pressed',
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
const css = compiler.build([...onClasses, 'hover:daw-brass-hover', ...thumbRings]);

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
        depth += css[index] === '{' ? 1 : css[index] === '}' ? -1 : 0;
        if (depth === 0) {
            return css.slice(start, index + 1);
        }
    }
    throw new Error(`The rule for ${className} does not close`);
}

describe('control states', () => {
    // Forced colours drop the lamp, the line, the glow and every shadow, which is all that tells on from off.
    it.each(onClasses)('gives %s a Highlight border under forced colours', (className) => {
        expect(ruleOf(className)).toMatch(
            /@media \(forced-colors: active\) \{[^{}]*(?:border-color:|border: 1px solid) Highlight;[^{}]*\}/u
        );
    });

    it("lets the slider thumb's focus ring win over its hover ring", () => {
        const [hover, focus] = thumbRings;

        expect(positionOf(focus)).toBeGreaterThan(positionOf(hover));
    });

    it.each(['active:daw-brass-pressed', 'data-[active=true]:daw-brass-pressed'])(
        'lets %s win over the brass hover',
        (className) => {
            expect(positionOf(className)).toBeGreaterThan(positionOf('hover:daw-brass-hover'));
        }
    );
});
