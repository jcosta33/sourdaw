import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { cn } from '#/utils/Styles/cn';

import { readStylesheet } from '../testing/readStylesheet';
import { readThemeToken, THEMES, type Theme } from '../testing/themeTokens';

type Rgba = { r: number; g: number; b: number; a: number };

const readSource = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

const tokensCss = readStylesheet('src/styles/tokens.css');
const floatingSurfaceCss = readStylesheet('src/styles/main.css');
const sliderSource = readSource('src/components/ui/slider.tsx');
const hammondSource = readSource(
    'src/modules/TimelineEditor/presentations/views/Inspector/layouts/HammondB3Layout.tsx'
);
const keyboardSource = readSource(
    'src/modules/WorkspaceShell/presentations/views/virtualKeyboard/VirtualKeyboardToolbar.tsx'
);

const readToken = (name: string): string => {
    const match = new RegExp(`${name}:\\s*([^;]+);`).exec(tokensCss);
    if (match?.[1] === undefined) {
        throw new Error(`token ${name} is not defined in tokens.css`);
    }
    return match[1].trim();
};

const parseColor = (value: string): Rgba => {
    const hex = /^#([0-9a-f]{6})$/i.exec(value);
    if (hex?.[1] !== undefined) {
        const n = parseInt(hex[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    }
    const rgba = /^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)$/.exec(value);
    if (rgba === null) {
        throw new Error(`unsupported colour ${value}`);
    }
    return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: Number(rgba[4]) };
};

const over = (top: Rgba, under: Rgba): Rgba => ({
    r: top.r * top.a + under.r * (1 - top.a),
    g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a),
    a: 1,
});

const channel = (value: number): number => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};

const luminance = (c: Rgba): number => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);

const contrast = (a: Rgba, b: Rgba): number => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
};

const color = (name: string): Rgba => parseColor(readToken(name));

const lerp = (from: number, to: number, t: number): number => from + (to - from) * t;

/**
 * The `daw-floating-surface` background over `base`: the metal gradient runs from its top token to its
 * bottom token down the surface, so sample the whole height. The gradient is opaque, so `base` only
 * shows through if a later layer is ever added.
 */
const floatingSurfaceBackgrounds = (base: Rgba): Rgba[] => {
    const block = /@utility daw-floating-surface \{([^}]*)\}/.exec(floatingSurfaceCss)?.[1];
    const stops = /linear-gradient\(180deg, var\((--[\w-]+)\), var\((--[\w-]+)\)\)/.exec(block ?? '');
    if (stops === null) {
        throw new Error('daw-floating-surface background gradient not found in main.css');
    }
    const top = color(stops[1] ?? '');
    const bottom = color(stops[2] ?? '');
    return Array.from({ length: 101 }, (_, step) => {
        const t = step / 100;
        const sheet = {
            r: lerp(top.r, bottom.r, t),
            g: lerp(top.g, bottom.g, t),
            b: lerp(top.b, bottom.b, t),
            a: lerp(top.a, bottom.a, t),
        };
        return over(sheet, base);
    });
};

const surfaceTokens = [
    '--surface-base',
    '--surface-default',
    '--surface-raised',
    '--surface-overlay',
    '--surface-dialog',
];
const darkFills = ['patina', 'peach', 'lavender'];
// Patina has no light case: the mockup draws #085457 on a #8f877d slot, which is 2.45:1.
const lightFills = ['peach', 'lavender'];

const classTokens = (classList: string): string[] => classList.split(/\s+/).filter((name) => name !== '');

const capture = (source: string, pattern: RegExp, label: string): string => {
    const value = pattern.exec(source)?.[1];
    if (value === undefined) {
        throw new Error(`${label} not found`);
    }
    return value;
};

/** The class literals the shared slider gives one of its parts, before whatever its caller adds. */
const sharedClasses = (slot: string, override: string): string => {
    const body = capture(
        sliderSource,
        new RegExp(`data-slot="${slot}"\\s*className=\\{cn\\(([\\s\\S]*?)${override}\\s*\\)\\}`),
        `${slot} classes`
    );
    return Array.from(body.matchAll(/'([^'\n]*)'/g), (literal) => literal[1] ?? '').join(' ');
};

const sharedTrack = sharedClasses('slider-track', 'trackClassName');
const sharedRange = sharedClasses('slider-range', 'rangeClassName');

/** What a caller passes to the shared slider under `prop`, or nothing. */
const passed = (source: string, prop: string): string => new RegExp(`${prop}="([^"]*)"`).exec(source)?.[1] ?? '';

type RailOwner = { name: string; track: string; range: string; fill: string };

const railOwner = (name: string, source: string, fill: string): RailOwner => ({
    name,
    track: cn(sharedTrack, passed(source, 'trackClassName')),
    range: cn(sharedRange, passed(source, 'rangeClassName')),
    fill,
});

const railOwners: RailOwner[] = [
    railOwner('shared slider', '', 'control-fill-patina'),
    railOwner('Hammond drawbar', hammondSource, 'control-fill-peach'),
    railOwner('virtual keyboard velocity', keyboardSource, 'virtual-key-velocity-fill'),
];

const themedContrast = (theme: Theme, top: string, under: string): number => {
    const ground = parseColor(readThemeToken(theme, under));
    return contrast(over(parseColor(readThemeToken(theme, top)), ground), ground);
};

describe('slider rail contrast (WCAG 1.4.11)', () => {
    it.each(surfaceTokens)('should keep the rail edge at 3:1 or more against %s', (surface) => {
        expect(contrast(color('--color-control-rail-edge'), color(surface))).toBeGreaterThanOrEqual(3);
    });

    it.each(['--color-bg-overlay', '--surface-dialog'])(
        'should keep the rail edge at 3:1 or more on the whole floating surface over %s',
        (base) => {
            const edge = color('--color-control-rail-edge');
            const baseColor = base === '--color-bg-overlay' ? color('--surface-overlay') : color(base);
            for (const background of floatingSurfaceBackgrounds(baseColor)) {
                expect(contrast(edge, background)).toBeGreaterThanOrEqual(3);
            }
        }
    );

    describe.each(THEMES)('the line in the slot, %s', (theme) => {
        it.each(surfaceTokens)('should keep the slot line at 3:1 or more against %s', (surface) => {
            expect(themedContrast(theme, '--color-slider-line', surface)).toBeGreaterThanOrEqual(3);
        });

        it.each(['--surface-overlay', '--surface-dialog'])(
            'should keep the slot line at 3:1 or more on the whole floating surface over %s',
            (base) => {
                const line = parseColor(readThemeToken(theme, '--color-slider-line'));
                const baseColor = parseColor(readThemeToken(theme, base));
                for (const background of floatingSurfaceBackgrounds(baseColor)) {
                    expect(contrast(line, background)).toBeGreaterThanOrEqual(3);
                }
            }
        );
    });

    // Darker grounds light's sliders also lie on: Crust's window, and the control strip, which runs from the inset
    // colour to the well. Dark's line touches its slot, so only light is read against these.
    it.each(['--color-surface-inset', '--color-surface-well', '--surface-deep'])(
        'should keep the light slot line at 3:1 or more against %s',
        (surface) => {
            expect(themedContrast('light', '--color-slider-line', surface)).toBeGreaterThanOrEqual(3);
        }
    );

    it.each(darkFills)('should keep the %s fill at 3:1 or more against the dark slot', (hue) => {
        expect(themedContrast('dark', `--color-control-fill-${hue}`, '--color-slider-slot')).toBeGreaterThanOrEqual(3);
    });

    it.each(lightFills)('should keep the %s fill at 3:1 or more against the light slot', (hue) => {
        expect(themedContrast('light', `--color-control-fill-${hue}`, '--color-slider-slot')).toBeGreaterThanOrEqual(3);
    });

    it('should run the line along the middle of the slot in dark, and along its upper or left edge in light', () => {
        expect(THEMES.map((theme) => readThemeToken(theme, '--slider-line-edge'))).toEqual(['1px', '0px']);
    });

    // Dark's line lies in the middle of the slot, so the slot is what it touches.
    it('should keep the dark line at 3:1 or more against the slot', () => {
        expect(themedContrast('dark', '--color-slider-line', '--color-slider-slot')).toBeGreaterThanOrEqual(3);
    });

    it.each(railOwners)('should draw the line along the $name slot, at the themed distance from its edge', (owner) => {
        const names = new Set(classTokens(owner.track));
        expect(names).toContain('bg-slider-slot');
        expect(names).toContain('before:absolute');
        expect(names).toContain('before:bg-slider-line');
        for (const part of ['inset-x-0', 'top-(--slider-line-edge)', 'h-px']) {
            expect(names).toContain(`data-[orientation=horizontal]:before:${part}`);
        }
        for (const part of ['inset-y-0', 'left-(--slider-line-edge)', 'w-px']) {
            expect(names).toContain(`data-[orientation=vertical]:before:${part}`);
        }
        expect(names).toContain('data-[orientation=horizontal]:h-[3px]');
        expect(names).toContain('data-[orientation=vertical]:w-[3px]');
    });

    it.each([
        { ...railOwners[0]!, axis: 'horizontal', inset: 'mx-0.5' },
        { ...railOwners[1]!, axis: 'vertical', inset: 'my-1' },
        { ...railOwners[2]!, axis: 'horizontal', inset: 'mx-0.5' },
    ])('should end the $name track where its cap stops', ({ track, axis, inset }) => {
        // Half of what the thumb box is wider than the 12px cap: 16px and 20px boxes.
        const insets = classTokens(track).filter((name) => name.startsWith(`data-[orientation=${axis}]:m`));
        expect(insets).toEqual([`data-[orientation=${axis}]:${inset}`]);
    });

    it.each(railOwners)('should paint the $name fill flat from its fill token', (owner) => {
        const paints = classTokens(owner.range).filter(
            (name) => name.startsWith('bg-') || name.startsWith('[background')
        );
        expect(paints).toEqual([`bg-${owner.fill}`]);
    });

    // The one fill whose hue follows the theme: patina is too faint on the light slot.
    it.each([
        { theme: 'dark', hue: 'patina' },
        { theme: 'light', hue: 'lavender' },
    ] as const)(
        'should draw the virtual keyboard velocity fill in $hue in $theme, at 3:1 or more against the slot',
        ({ theme, hue }) => {
            const token = '--color-virtual-key-velocity-fill';

            expect(readThemeToken(theme, token)).toBe(readThemeToken(theme, `--color-control-fill-${hue}`));
            expect(themedContrast(theme, token, '--color-slider-slot')).toBeGreaterThanOrEqual(3);
            expect(classTokens(railOwners[2]!.range)).toContain('forced-colors:bg-[Highlight]');
        }
    );
});
