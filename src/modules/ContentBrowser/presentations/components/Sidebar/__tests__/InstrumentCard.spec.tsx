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

import * as instrumentCardExports from '../InstrumentCard';
import { InstrumentCard, FERMENTER_THEME, TOASTER_THEME, KNEAD_THEME } from '../InstrumentCard';

describe('InstrumentCard', () => {
    it('should render label and invoke onClick', () => {
        const onClick = vi.fn();
        render(
            <InstrumentCard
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
            <InstrumentCard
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
            <InstrumentCard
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
            <InstrumentCard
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
