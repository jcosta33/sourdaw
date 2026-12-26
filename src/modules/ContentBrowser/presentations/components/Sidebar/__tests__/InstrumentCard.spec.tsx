import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';

import {
    CARD_FOCUS_BAND_CLASS_NAME,
    CARD_GRADIENT_CLASS_NAME,
    DEVICE_COLOUR_CLASS_NAME,
    InstrumentCard,
    KIND_COLOUR_CLASS_NAME,
} from '../InstrumentCard';

import type { DeviceArtId } from '../deviceArt';

const DEVICE_IDS = Object.keys(DEVICE_COLOUR_CLASS_NAME) as DeviceArtId[];

describe('InstrumentCard', () => {
    it('paints the device-tinted gradient and the focus band on its button', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        const classNames = screen.getByRole('button').className.split(' ');
        for (const className of [...CARD_GRADIENT_CLASS_NAME.split(' '), ...CARD_FOCUS_BAND_CLASS_NAME.split(' ')]) {
            expect(classNames).toContain(className);
        }
    });

    it('colours the kind word by the device colour and sets the name in the primary text colour', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        expect(screen.getByText('Orchestra').className.split(' ')).toContain(KIND_COLOUR_CLASS_NAME);
        expect(screen.getByText('Levain')).toHaveClass('text-text-primary');
    });

    it('hides its art under forced colours', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        const art = screen.getByRole('button').querySelector('svg');
        expect(art).toHaveClass('forced-colors:hidden');
    });

    it.each(DEVICE_IDS)('reads the %s device colour from its own literal device class', (deviceId) => {
        render(<InstrumentCard deviceId={deviceId} label="Card" kind="Kind" description="d" onClick={vi.fn()} />);
        expect(screen.getByRole('button').className.split(' ')).toContain(DEVICE_COLOUR_CLASS_NAME[deviceId]);
    });

    it('should render label and invoke onClick', () => {
        const onClick = vi.fn();
        render(
            <InstrumentCard
                deviceId="levain"
                label="Levain"
                kind="Orchestra"
                description="Test description"
                onClick={onClick}
            />
        );
        expect(screen.getByText('Levain')).toBeTruthy();
        expect(screen.getByText('Orchestra')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /Levain/ }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('names the card by its label and kind', () => {
        render(
            <InstrumentCard deviceId="toaster" label="Toaster" kind="Drum machine" description="d" onClick={vi.fn()} />
        );
        expect(screen.getByRole('button', { name: 'Toaster Drum machine' })).toBeInTheDocument();
    });

    it('keeps the description as the accessible description and the tooltip', () => {
        render(
            <InstrumentCard
                deviceId="grand-boule"
                label="Grand Boule"
                kind="Piano"
                description="Physical modeling · 88 keys · Modal synthesis · Pedals"
                onClick={vi.fn()}
            />
        );
        const card = screen.getByRole('button');
        expect(card).toHaveAccessibleDescription('Physical modeling · 88 keys · Modal synthesis · Pedals');
        expect(card).toHaveAttribute('title', 'Physical modeling · 88 keys · Modal synthesis · Pedals');
    });

    it('draws its art out of the accessible tree', () => {
        render(<InstrumentCard deviceId="crust" label="Crust" kind="Limiter" description="d" onClick={vi.fn()} />);
        const art = screen.getByRole('button').querySelector('svg');
        expect(art).toHaveAttribute('aria-hidden', 'true');
    });

    it('keeps the shared keyboard focus style', () => {
        render(<InstrumentCard deviceId="proof" label="Proof" kind="Mastering" description="d" onClick={vi.fn()} />);
        const classNames = screen.getByRole('button').className.split(' ');
        for (const className of FOCUS_ROW_CLASS_NAME.split(' ')) {
            expect(classNames).toContain(className);
        }
    });

    it('fires onClick when clicked regardless of device', () => {
        const onClick = vi.fn();
        render(<InstrumentCard deviceId="yeast" label="Yeast" kind="MIDI FX" description="d" onClick={onClick} />);
        fireEvent.click(screen.getByRole('button', { name: /Yeast/ }));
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
    for (const [name, exported] of Object.entries(instrumentCardExports)) {
        if (typeof exported !== 'object') {
            continue;
        }
        const { unmount } = render(
            <InstrumentCard icon={Piano} label="X" badge="Y" description="d" theme={exported} onClick={vi.fn()} />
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

function tintOf(element: Element, utility: 'bg' | 'from' | 'to'): Tint {
    const [, colour = '', percent = ''] = classMatch(element, new RegExp(`^${utility}-${COLOUR}/(\\d+)$`, 'u'));
    return { colour, alpha: Number(percent) / 100 };
}

/** The three stops of the card's gradient as painted, at rest and pointed at. */
function cardGrounds(theme: Theme, card: Element, ground: string): string[] {
    const classNames = card.className.split(' ');
    expect(classNames).toContain('via-surface-raised');
    const end = tintOf(card, 'to');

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
    const fill = tintOf(filled, 'bg');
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
    for (const [name, exported] of Object.entries(instrumentCardExports)) {
        if (typeof exported !== 'object') {
            continue;
        }
        const { unmount } = render(
            <InstrumentCard icon={Piano} label="X" badge="Y" description="d" theme={exported} onClick={vi.fn()} />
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
        'FERMENTER_THEME badge 3.82',
        'TOASTER_THEME badge 4.04',
        'LEVAIN_THEME badge 3.63',
        'PROOF_THEME badge 4.22',
        'KNEAD_THEME badge 3.73',
        'SCORING_THEME icon 2.22',
        'SCORING_THEME badge 2.22',
        'DUTCH_OVEN_THEME badge 4.18',
        'GLUTEN_THEME badge 3.83',
        'GRINDER_THEME badge 4.45',
        'YEAST_THEME icon 2.93',
        'YEAST_THEME badge 2.93',
        'CRUMBS_THEME badge 3.83',
        'CRUST_THEME badge 3.48',
    ],
    light: [
        'TOASTER_THEME badge 4.49',
        'LEVAIN_THEME badge 3.30',
        'KNEAD_THEME badge 3.69',
        'BACTERIA_THEME badge 3.12',
        'GRINDER_THEME badge 3.68',
    ],
};

describe('InstrumentCard marks', () => {
    it.each(THEMES)('reads its icon at 3:1 and its badge at 4.5:1 in %s, but for the named accents', (theme) => {
        expect(markShortfalls(theme)).toEqual(ACCENT_ON_ITS_OWN_TINT[theme]);
    });
});

describe('InstrumentCard focus line', () => {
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
