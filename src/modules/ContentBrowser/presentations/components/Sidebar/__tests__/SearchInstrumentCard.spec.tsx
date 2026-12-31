import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { render, screen, fireEvent } from '@testing-library/react';
import { Piano } from 'lucide-react';
import { describe, it, expect, vi } from 'vitest';

import {
    contrastRatio,
    mix,
    readThemeToken,
    type Theme,
    THEMES,
    withLightnessAndChroma,
} from '#/styles/testing/themeTokens';

import * as searchInstrumentCardExports from '../../../views/Sidebar/searchInstrumentCards';
import { FERMENTER_THEME, TOASTER_THEME, KNEAD_THEME } from '../../../views/Sidebar/searchInstrumentCards';
import { SearchInstrumentCard } from '../SearchInstrumentCard';

describe('SearchInstrumentCard', () => {
    it('should render label and invoke onClick', () => {
        const onClick = vi.fn();
        render(
            <SearchInstrumentCard
                icon={Piano}
                label="Levain"
                badge="Synth"
                description="Test description"
                theme={FERMENTER_THEME}
                onClick={onClick}
            />
        );
        expect(screen.getByText('Levain')).toBeTruthy();
        expect(screen.getByText('Synth')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /Levain/ }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('renders the description text', () => {
        render(
            <SearchInstrumentCard
                icon={Piano}
                label="X"
                badge="Y"
                description="A rich sampled piano with 12 mic positions"
                theme={FERMENTER_THEME}
                onClick={vi.fn()}
            />
        );
        expect(screen.getByText('A rich sampled piano with 12 mic positions')).toBeTruthy();
    });

    it('renders the badge text in uppercase', () => {
        render(
            <SearchInstrumentCard
                icon={Piano}
                label="X"
                badge="Drums"
                description="d"
                theme={TOASTER_THEME}
                onClick={vi.fn()}
            />
        );
        // Badge is rendered with uppercase tracking — the text is "Drums"
        expect(screen.getByText('Drums')).toBeTruthy();
    });

    it('fires onClick when clicked regardless of theme', () => {
        const onClick = vi.fn();
        render(
            <SearchInstrumentCard
                icon={Piano}
                label="Knead"
                badge="Pitch"
                description="d"
                theme={KNEAD_THEME}
                onClick={onClick}
            />
        );
        fireEvent.click(screen.getByRole('button', { name: /Knead/ }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});

// The browser panel's `aside` paints `bg-surface-tray`; its tabs, scroll area and sections add no fill of their own.
const CARD_GROUNDS = ['--color-surface-tray'];

const tailwindTheme = readFileSync(resolve(process.cwd(), 'node_modules/tailwindcss/theme.css'), 'utf8');

type CardState = { focused: boolean; hovered: boolean };

type Tint = { colour: string; alpha: number };

function renderCardClassNames(): [string, string[]][] {
    const cards: [string, string[]][] = [];
    for (const [name, exported] of Object.entries(searchInstrumentCardExports)) {
        if (typeof exported !== 'object') {
            continue;
        }
        const { unmount } = render(
            <SearchInstrumentCard icon={Piano} label="X" badge="Y" description="d" theme={exported} onClick={vi.fn()} />
        );
        cards.push([name, screen.getByRole('button').className.split(' ')]);
        unmount();
    }
    return cards;
}

function variantsApply(variants: string, { focused, hovered }: CardState): boolean {
    if (variants.includes('not-focus-visible:') && focused) {
        return false;
    }
    return !variants.includes('hover:') || hovered;
}

function startTint(classNames: string[], state: CardState): Tint {
    let resting: Tint | undefined;
    let pointedAt: Tint | undefined;
    for (const className of classNames) {
        const match = /^((?:not-focus-visible:|hover:)*)from-(.+)\/(\d+)$/u.exec(className);
        if (match === null) {
            continue;
        }
        const [, variants = '', colour = '', percent = ''] = match;
        if (!variantsApply(variants, state)) {
            continue;
        }
        const tint = { colour, alpha: Number(percent) / 100 };
        if (variants.includes('hover:')) {
            pointedAt = tint;
        } else {
            resting = tint;
        }
    }
    const shown = pointedAt ?? resting;
    if (shown === undefined) {
        throw new Error(`No start colour in ${classNames.join(' ')}`);
    }
    return shown;
}

function tintHex(theme: Theme, colour: string): string {
    const token = /^\[var\((--[\w-]+)\)\]$/u.exec(colour)?.[1];
    if (token !== undefined) {
        return readThemeToken(theme, token);
    }
    // Tailwind's own greys are chromaless `oklch()` values, so only their lightness is needed.
    const lightness = new RegExp(`--color-${colour}: oklch\\(([\\d.]+)% 0 none\\)`, 'u').exec(tailwindTheme)?.[1];
    if (lightness === undefined) {
        throw new Error(`Tailwind's theme has no grey named ${colour}`);
    }
    return withLightnessAndChroma('#000000', Number(lightness) / 100, 0);
}

function hoverFill(theme: Theme, classNames: string[], ground: string): string {
    const percent = classNames.join(' ').match(/(?:^| )hover:bg-surface-raised\/(\d+)(?: |$)/u)?.[1];
    if (percent === undefined) {
        throw new Error(`No hover fill in ${classNames.join(' ')}`);
    }
    return mix(readThemeToken(theme, '--color-surface-raised'), readThemeToken(theme, ground), Number(percent) / 100);
}

function focusLineRatio(theme: Theme, classNames: string[], ground: string): number {
    const { colour, alpha } = startTint(classNames, { focused: true, hovered: true });
    const corner = mix(tintHex(theme, colour), hoverFill(theme, classNames, ground), alpha);
    return contrastRatio(readThemeToken(theme, '--color-ring'), corner);
}

/** A class that names a colour: a token, a Tailwind grey or a text token. */
const COLOUR = String.raw`(\[var\(--[\w-]+\)\]|neutral-\d+|text-[a-z-]+)`;

function paintHex(theme: Theme, colour: string): string {
    return colour.startsWith('text-') ? readThemeToken(theme, `--color-${colour}`) : tintHex(theme, colour);
}

function classMatch(element: Element, pattern: RegExp): RegExpExecArray {
    for (const className of element.getAttribute('class')?.split(' ') ?? []) {
        const match = pattern.exec(className);
        if (match !== null) {
            return match;
        }
    }
    throw new Error(`No class matching ${pattern.source} on ${element.outerHTML}`);
}

/** A fill's strength, written as a number or as a theme token holding a percentage. */
function alphaOf(theme: Theme, strength: string): number {
    const token = /^\((--[\w-]+)\)$/u.exec(strength)?.[1];
    if (token === undefined) {
        return Number(strength) / 100;
    }
    const percent = /^(\d+)%$/u.exec(readThemeToken(theme, token))?.[1];
    if (percent === undefined) {
        throw new Error(`${token} is not a whole percentage in ${theme}`);
    }
    return Number(percent) / 100;
}

function tintOf(theme: Theme, element: Element, utility: 'bg' | 'from' | 'to'): Tint {
    const pattern = new RegExp(`^${utility}-${COLOUR}/(\\d+|\\(--[\\w-]+\\))$`, 'u');
    const [, colour = '', strength = ''] = classMatch(element, pattern);
    return { colour, alpha: alphaOf(theme, strength) };
}

/** The three stops of the card's gradient as painted, at rest and pointed at. */
function cardGrounds(theme: Theme, card: Element, ground: string): string[] {
    const classNames = card.className.split(' ');
    expect(classNames).toContain('via-surface-raised');
    const end = tintOf(theme, card, 'to');

    return [false, true].flatMap((hovered) => {
        const start = startTint(classNames, { focused: false, hovered });
        const under = hovered ? hoverFill(theme, classNames, ground) : readThemeToken(theme, ground);
        return [
            mix(tintHex(theme, start.colour), under, start.alpha),
            readThemeToken(theme, '--color-surface-raised'),
            mix(tintHex(theme, end.colour), under, end.alpha),
        ];
    });
}

/** The lowest contrast of a mark's colour on its own fill, over every stop the card can put under it. */
function lowestRatio(theme: Theme, mark: Element, filled: Element, grounds: string[]): number {
    const [, colour = ''] = classMatch(mark, new RegExp(`^text-${COLOUR}$`, 'u'));
    const fill = tintOf(theme, filled, 'bg');
    return Math.min(
        ...grounds.map((ground) =>
            contrastRatio(paintHex(theme, colour), mix(paintHex(theme, fill.colour), ground, fill.alpha))
        )
    );
}

/** Two places, never rounded up to the figure a mark has not reached. */
function roundedDown(ratio: number): string {
    return (Math.floor(ratio * 100) / 100).toFixed(2);
}

function markShortfalls(theme: Theme): string[] {
    const shortfalls: string[] = [];
    for (const [name, exported] of Object.entries(searchInstrumentCardExports)) {
        if (typeof exported !== 'object') {
            continue;
        }
        const { unmount } = render(
            <SearchInstrumentCard icon={Piano} label="X" badge="Y" description="d" theme={exported} onClick={vi.fn()} />
        );
        const card = screen.getByRole('button');
        const badge = screen.getByText('Y');
        const icon = card.querySelector('svg');
        const iconBox = icon?.parentElement;
        if (!icon || !iconBox) {
            throw new Error(`${name} draws no icon`);
        }
        for (const ground of CARD_GROUNDS) {
            const grounds = cardGrounds(theme, card, ground);
            const iconRatio = lowestRatio(theme, icon, iconBox, grounds);
            const badgeRatio = lowestRatio(theme, badge, badge, grounds);
            if (iconRatio < 3) {
                shortfalls.push(`${name} icon ${roundedDown(iconRatio)}`);
            }
            if (badgeRatio < 4.5) {
                shortfalls.push(`${name} badge ${roundedDown(badgeRatio)}`);
            }
        }
        unmount();
    }
    return shortfalls;
}

// Each of these draws its mark in its own accent on a tint of that accent, which narrows the gap between the two.
// They fall short until the accents or their tints change; the figure is the lowest over the card's gradient.
const ACCENT_ON_ITS_OWN_TINT: Record<Theme, readonly string[]> = {
    dark: [
        'SCORING_THEME icon 2.22',
        'SCORING_THEME badge 2.55',
        'YEAST_THEME icon 2.93',
        'YEAST_THEME badge 3.58',
        'CRUST_THEME badge 4.45',
    ],
    light: ['LEVAIN_THEME badge 4.03', 'BACTERIA_THEME badge 3.79'],
};

describe('SearchInstrumentCard marks', () => {
    it.each(THEMES)('reads its icon at 3:1 and its badge at 4.5:1 in %s, but for the named accents', (theme) => {
        expect(markShortfalls(theme)).toEqual(ACCENT_ON_ITS_OWN_TINT[theme]);
    });
});

describe('SearchInstrumentCard focus line', () => {
    it.each(THEMES)('keeps 3:1 on every card focused and pointed at in %s', (theme) => {
        const ratios = renderCardClassNames().flatMap(([name, classNames]) =>
            CARD_GROUNDS.map((ground) => ({ name, ground, ratio: focusLineRatio(theme, classNames, ground) }))
        );

        expect(ratios).toHaveLength(14 * CARD_GROUNDS.length);
        expect(ratios.filter(({ ratio }) => ratio < 3)).toEqual([]);
    });

    it('keeps the hover tint on a card pointed at without focus', () => {
        for (const [name, classNames] of renderCardClassNames()) {
            const resting = startTint(classNames, { focused: false, hovered: false });
            const pointedAt = startTint(classNames, { focused: false, hovered: true });

            expect(pointedAt.alpha, name).toBeGreaterThan(resting.alpha);
        }
    });
});
