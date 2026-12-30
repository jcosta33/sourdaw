/**
 * Every Lucide icon and every 16x16 `icon-line` drawing strokes its shapes at 1.2px at any drawn size, without
 * scaling the stroke with the icon. An ordinary svg keeps its own stroke.
 *
 * This compiles the stylesheet with the installed Tailwind and matches the compiled selector against rendered shapes.
 * jsdom does not resolve `@layer` in its cascade, so the claim is asserted on the compiled rule's selector and body.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { createElement } from 'react';

import { render } from '@testing-library/react';
import { ChevronLeft, Circle } from 'lucide-react';
import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { readStylesheet } from '../testing/readStylesheet';

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

const compiler = await compile(readStylesheet('src/styles/main.css'), {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});

const css = compiler.build([]);

// The value a custom property holds in the compiled sheet.
function declaredValue(property: string): string | undefined {
    const escaped = property.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return new RegExp(`${escaped}:\\s*([^;}]+);`, 'u').exec(css)?.[1]?.trim();
}

// The rule that sets the icon stroke width: its selector list, read as one string, and its body.
function iconStrokeRule(): { selector: string; body: string } {
    const match = /([^{}]+)\{([^{}]*stroke-width:\s*var\(--icon-stroke-width\)[^{}]*)\}/u.exec(css);
    if (match === null) {
        throw new Error('the compiled stylesheet has no rule setting stroke-width to var(--icon-stroke-width)');
    }
    return { selector: match[1]?.trim() ?? '', body: match[2] ?? '' };
}

function strokeRuleMatches(element: Element | null): boolean {
    if (element === null) {
        throw new Error('no shape rendered to test');
    }
    return element.matches(iconStrokeRule().selector);
}

describe('icon stroke width', () => {
    it('declares the icon stroke token at 1.2px', () => {
        expect(declaredValue('--icon-stroke-width')).toBe('1.2px');
    });

    it('sets the shapes to the token with a non-scaling stroke', () => {
        const { body } = iconStrokeRule();

        expect(body).toMatch(/stroke-width:\s*var\(--icon-stroke-width\)/u);
        expect(body).toMatch(/vector-effect:\s*non-scaling-stroke/u);
    });

    it('matches the shapes of a real Lucide icon', () => {
        const { container } = render(createElement(ChevronLeft));

        expect(container.querySelector('svg')?.classList.contains('lucide')).toBe(true);
        expect(strokeRuleMatches(container.querySelector('path'))).toBe(true);
    });

    it('matches the shapes of a 16x16 icon-line drawing', () => {
        const { container } = render(
            createElement(
                'svg',
                { className: 'icon-line', viewBox: '0 0 16 16' },
                createElement('path', { d: 'M4 8h8' })
            )
        );

        expect(strokeRuleMatches(container.querySelector('path'))).toBe(true);
    });

    it('leaves a filled dot marked icon-dot its own stroke, and takes an unmarked ring', () => {
        const dot = render(createElement(Circle, { className: 'icon-dot' }));
        const ring = render(createElement(Circle));

        expect(strokeRuleMatches(dot.container.querySelector('circle'))).toBe(false);
        expect(strokeRuleMatches(ring.container.querySelector('circle'))).toBe(true);
    });

    it('leaves the shapes of an ordinary svg unmatched', () => {
        const { container } = render(
            createElement('svg', { viewBox: '0 0 24 24' }, createElement('path', { d: 'M4 8h8' }))
        );

        expect(strokeRuleMatches(container.querySelector('path'))).toBe(false);
    });
});
