/**
 * Which rule wins when a `daw-*` surface and a colour class sit on one element.
 *
 * Tailwind places a custom utility among the other classes by the properties it declares, and the
 * later rule wins. Removing a declaration can therefore move a surface past every `bg-*` class, so
 * this compiles `main.css` with the installed Tailwind and reads the order it emits.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

// Every `daw-*` utility in main.css, with what a colour class on the same element may change.
const surfaces = [
    // A caller may recolour the fill or the shadow of these, for a selected tab say.
    ['daw-panel-surface', 'recoloured'],
    ['daw-inset-surface', 'recoloured'],
    ['daw-floating-surface', 'recoloured'],
    ['daw-scrollbar-thumb', 'recoloured'],
    ['daw-empty-state-surface', 'recoloured'],
    // Its top edge stays when a class recolours only the top border.
    ['daw-display-surface', 'recolouredKeepingTop'],
    ['daw-readout-well', 'recoloured'],
    // The floor and the seam that other parts are built from.
    ['daw-recess', 'recolouredBorderless'],
    // A device's screen is the recess over its own bed.
    ['daw-screen', 'recolouredBorderless'],
    // A select's chevron draws no fill or border, so every colour class on the select still applies.
    ['daw-select-chevron', 'fullyRecoloured'],
    ['daw-flush', 'shadowOnly'],
    // Forced colours draw the foot of a selected item; a border colour class on the same element still wins.
    ['daw-forced-on', 'fullyRecoloured'],
    // The focus outline is drawn inside the edge.
    ['daw-forced-focus', 'fixed'],
    // Bands, strips and cards keep the look they draw.
    ['daw-seam', 'fixed'],
    ['daw-groove-x', 'fixed'],
    ['daw-groove-y', 'fixed'],
    ['daw-header-band', 'fixed'],
    ['daw-control-strip', 'fixed'],
    ['daw-analysis-card', 'fixed'],
    // It draws a rule along its foot and no shadow, so a shadow class applies.
    ['daw-analysis-card-header', 'shadowOnly'],
    // A key shades whatever ground it is given, so a caller's fill keeps the recess.
    // A key draws no border outside forced colours, so there is none for a screen to recolour.
    ['daw-key', 'recolouredBorderless'],
    ['daw-key-hover', 'recolouredBorderless'],
    ['daw-key-on', 'recolouredBorderless'],
    // Brass and the slider's and knob's caps are drawn as images, which a fill class does not cover.
    ['daw-cap', 'shadowOnly'],
    ['daw-brass', 'shadowOnly'],
    ['daw-brass-hover', 'shadowOnly'],
    ['daw-brass-pressed', 'shadowOnly'],
    ['daw-knob-cap', 'shadowOnly'],
    // The lamp line is an image over whatever fill the key has, which a fill class therefore keeps.
    ['daw-lamp-line', 'shadowOnly'],
    // The fader draws these itself: a cap and marks painted as images, and a slot with a floor of its own.
    ['daw-fader-cap', 'shadowOnly'],
    ['daw-fader-slot', 'recolouredBorderless'],
    ['daw-fader-tick', 'fullyRecoloured'],
    ['daw-fader-mark', 'fullyRecoloured'],
    // The bulb is a switch's own light, which only its `before:` variant draws.
    ['daw-bulb', 'recolouredBorderless'],
    // A lit LED's lamp and socket. Its rim is the LED's own border class.
    ['daw-led', 'recolouredBorderless'],
    // A ghost key's edge. It declares nothing outside forced colours, where its system colour stands.
    ['daw-ghost-edge', 'fixed'],
] as const;

type Winner = 'class' | 'surface';
type Expected = {
    readonly background: Winner;
    readonly shadow: Winner;
    readonly border: Winner;
    readonly borderTop: Winner;
};

const rules: Record<(typeof surfaces)[number][1], Expected> = {
    recoloured: { background: 'class', shadow: 'class', border: 'surface', borderTop: 'class' },
    // It draws no border, so only its floor and shadow are there to recolour.
    recolouredBorderless: { background: 'class', shadow: 'class', border: 'surface', borderTop: 'surface' },
    fullyRecoloured: { background: 'class', shadow: 'class', border: 'class', borderTop: 'class' },
    recolouredKeepingTop: { background: 'class', shadow: 'class', border: 'surface', borderTop: 'surface' },
    fixed: { background: 'surface', shadow: 'surface', border: 'surface', borderTop: 'surface' },
    shadowOnly: { background: 'surface', shadow: 'class', border: 'surface', borderTop: 'surface' },
};

// These only set a value for another rule to paint with, so they win or lose against no colour class.
const layerDefinitions = ['daw-lamp-tone', 'daw-cap-line-lying'];

// These draw only under forced colours, where no colour class of a theme applies.
const forcedColourMarks = ['daw-forced-on'];

const drawnOverAnalysisCard = [
    'daw-header-band',
    'daw-control-strip',
    'bacteria-faceplate',
    'crust-faceplate',
    'crumbs-faceplate',
];

const probes = {
    background: 'bg-[var(--probe)]',
    shadow: 'shadow-[0_0_1px_red]',
    border: 'border-[var(--probe)]',
    borderTop: 'border-t-[var(--probe)]',
} as const;

const stylesDirectory = resolve(process.cwd(), 'src/styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');
const mainStylesheet = readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8');

const compiler = await compile(mainStylesheet, {
    base: stylesDirectory,
    loadStylesheet: (id, base) => {
        const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
    },
});
const css = compiler.build([...surfaces.map(([name]) => name), ...drawnOverAnalysisCard, ...Object.values(probes)]);

function positionOf(className: string): number {
    const selector = `.${className.replaceAll(/[^\w-]/gu, (character) => `\\${character}`)} {`;
    const position = css.indexOf(selector);
    if (position === -1) {
        throw new Error(`Tailwind emitted no rule for ${className}`);
    }
    return position;
}

function winnerBetween(surface: string, className: string): Winner {
    return positionOf(className) > positionOf(surface) ? 'class' : 'surface';
}

describe('surface utility order', () => {
    it('has a decision for every daw surface in main.css', () => {
        const declared = Array.from(mainStylesheet.matchAll(/^@utility (daw-[\w-]+)/gmu), (match) => match[1]);

        // The forced-colors marks are among the surfaces, which hold their order too.
        const decided = [...surfaces.map(([name]) => name), ...layerDefinitions];
        expect(decided.toSorted()).toEqual(declared.toSorted());
    });

    it.each(forcedColourMarks)('has %s declare nothing outside its forced-colors query', (utility) => {
        const body = new RegExp(`^@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'mu').exec(mainStylesheet)?.[1] ?? '';

        expect(body.trim()).toMatch(/^@media \(forced-colors: active\) \{[^{}]*\}$/u);
    });

    it.each(layerDefinitions)('has %s declare nothing but custom properties', (utility) => {
        const body = new RegExp(`^@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'mu').exec(mainStylesheet)?.[1] ?? '';
        const properties = body
            .split(';')
            .map((declaration) => declaration.split(':')[0]?.trim() ?? '')
            .filter((property) => property !== '');

        expect(properties.length).toBeGreaterThan(0);
        expect(properties.filter((property) => !property.startsWith('--'))).toEqual([]);
    });

    // Forced colours drop a background image, so a sheet's gradient needs a solid colour beneath it.
    it.each(['daw-panel-surface', 'daw-floating-surface', 'daw-header-band'])(
        'keeps %s opaque under its gradient',
        (utility) => {
            const body = new RegExp(`^@utility ${utility} \\{([\\s\\S]*?)\\n\\}`, 'mu').exec(mainStylesheet)?.[1] ?? '';
            const background = /background:\s*([^;]+);/u.exec(body)?.[1] ?? '';

            expect(background.trimEnd()).toMatch(/,\s*var\(--surface-base\)$/u);
        }
    );

    it.each(surfaces)(
        'settles %s against background, shadow, border and top-border colour classes',
        (surface, rule) => {
            expect({
                background: winnerBetween(surface, probes.background),
                shadow: winnerBetween(surface, probes.shadow),
                border: winnerBetween(surface, probes.border),
                borderTop: winnerBetween(surface, probes.borderTop),
            }).toEqual(rules[rule]);
        }
    );

    it.each(drawnOverAnalysisCard)('lets %s draw over an analysis card', (utility) => {
        expect(winnerBetween('daw-analysis-card', utility)).toBe('class');
    });
});
