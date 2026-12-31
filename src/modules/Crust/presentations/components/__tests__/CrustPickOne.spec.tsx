import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';
import { readColour, surfaceBackdrops } from '#/styles/testing/surfaceBackdrops';
import { contrastRatio, mix, readThemeToken, THEMES, type Theme } from '#/styles/testing/themeTokens';

import { CrustPickOne } from '../CrustPickOne';

const OPTIONS = [
    { value: 1, label: 'Off' },
    { value: 2, label: '2×' },
] as const;

function renderPickOne({ deadReason = null }: { deadReason?: string | null } = {}) {
    const onChoose = vi.fn<(value: 1 | 2) => void>();
    render(<CrustPickOne name="Factor" options={OPTIONS} chosen={2} onChoose={onChoose} deadReason={deadReason} />);
    const group = within(screen.getByRole('group', { name: 'Factor' }));

    return { onChoose, key: (name: string) => group.getByRole('button', { name }) };
}

describe('a Crust pick-one group', () => {
    it('presses only the chosen key and reports the key clicked', () => {
        const { key, onChoose } = renderPickOne();

        expect(key('2×')).toHaveAttribute('aria-pressed', 'true');
        expect(key('Off')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(key('Off'));

        expect(onChoose).toHaveBeenCalledExactlyOnceWith(1);
    });

    it('keeps dead keys focusable, pressed state and reason included, and writes nothing', () => {
        const { key, onChoose } = renderPickOne({ deadReason: 'Turn Saturation on first' });

        for (const name of ['Off', '2×']) {
            expect(key(name)).toHaveAttribute('aria-disabled', 'true');
            expect(key(name)).not.toBeDisabled();
            expect(key(name)).toHaveAccessibleDescription('Turn Saturation on first');
        }
        expect(key('2×')).toHaveAttribute('aria-pressed', 'true');
        key('Off').focus();
        expect(key('Off')).toHaveFocus();

        fireEvent.click(key('Off'));

        expect(onChoose).not.toHaveBeenCalled();
    });

    it('dims keys with no effect, says why and still reports the key clicked', () => {
        const onChoose = vi.fn<(value: 1 | 2) => void>();
        render(
            <CrustPickOne
                name="Factor"
                options={OPTIONS}
                chosen={2}
                onChoose={onChoose}
                noEffectReason="No effect while Mix is 0%."
            />
        );
        const off = screen.getByRole('button', { name: 'Off' });

        expect(off).not.toHaveAttribute('aria-disabled');
        expect(off).toHaveAccessibleDescription('No effect while Mix is 0%.');
        expect(screen.getByRole('button', { name: '2×' })).toHaveClass('daw-quiet-chosen', 'text-(--quiet-label)');
        fireEvent.click(off);

        expect(onChoose).toHaveBeenCalledExactlyOnceWith(1);
    });
});

/** `--quiet-label`, mixed as the stylesheet mixes it. */
function quietLabel(theme: Theme): string {
    const declarations = stylesheetRules().flatMap((rule) => rule.declarations);
    const value = declarations.find(({ property }) => property === '--quiet-label')?.value ?? '';
    const mixed = /^color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, var\((--[\w-]+)\)\)$/u.exec(value);
    const [, top, percent, under] = mixed ?? [];
    if (top === undefined || under === undefined) {
        throw new Error(`Cannot read --quiet-label from ${value}`);
    }
    return mix(readThemeToken(theme, top), readThemeToken(theme, under), Number(percent) / 100);
}

const RESTING_INKS = new Map<string, (theme: Theme) => string>([
    ['text-choice', (theme) => readThemeToken(theme, '--color-choice')],
    ['text-choice-idle', (theme) => readThemeToken(theme, '--color-choice-idle')],
    ['text-label-unavailable', (theme) => readThemeToken(theme, '--color-label-unavailable')],
    ['text-(--quiet-label)', quietLabel],
]);

/** A key's text at rest on the window sheet, under its own fill if it has one: the lower end of the sheet. */
function restingContrast(key: HTMLElement, theme: Theme): number {
    const inks = Array.from(key.classList).flatMap((name) => RESTING_INKS.get(name) ?? []);
    expect(inks).toHaveLength(1);
    const ink = inks[0]?.(theme) ?? '';

    // Opacity fades text and leaves its colour class as it was.
    for (let node: HTMLElement | null = key; node !== null; node = node.parentElement) {
        expect(node.className).not.toMatch(/(?:^|[\s:])opacity-(?!100\b)/u);
    }

    const fill = readColour(theme, 'var(--color-choice-fill)');
    const isFilled = key.classList.contains('bg-choice-fill');
    const sheets = surfaceBackdrops(theme, 'daw-floating-surface');
    const grounds = sheets.map((sheet) => (isFilled ? mix(fill.hex, sheet, fill.alpha) : sheet));

    return Math.min(...grounds.map((ground) => contrastRatio(ink, ground)));
}

type Reason = { deadReason?: string; noEffectReason?: never } | { deadReason?: never; noEffectReason: string };

function restingContrasts(theme: Theme, reason: Reason = {}): { chosen: number; other: number } {
    const { unmount } = render(
        <CrustPickOne name="Factor" options={OPTIONS} chosen={2} onChoose={vi.fn()} {...reason} />
    );
    const chosenKey = screen.getByRole('button', { name: '2×' });
    expect(chosenKey).toHaveClass('bg-choice-fill', 'daw-forced-on');
    const contrasts = {
        chosen: restingContrast(chosenKey, theme),
        other: restingContrast(screen.getByRole('button', { name: 'Off' }), theme),
    };
    unmount();

    return contrasts;
}

describe.each(THEMES)('the text of dimmed Crust pick-one keys in %s', (theme) => {
    it('holds 4.5:1 on every key that still takes a choice, the chosen one quieter than live', () => {
        const live = restingContrasts(theme);
        const dimmed = restingContrasts(theme, { noEffectReason: 'No effect while Mix is 0%.' });

        expect(dimmed.chosen).toBeGreaterThanOrEqual(4.5);
        expect(dimmed.other).toBeGreaterThanOrEqual(4.5);
        expect(dimmed.chosen).toBeLessThan(live.chosen);
    });

    it('holds 4.5:1 on the set key of a dead group and draws a refused one in the unavailable tone', () => {
        const live = restingContrasts(theme);
        const dead = restingContrasts(theme, { deadReason: 'Turn Saturation on first' });

        expect(dead.chosen).toBeGreaterThanOrEqual(4.5);
        expect(dead.chosen).toBeLessThan(live.chosen);
        // The shared unavailable tone is made to hold 3:1, on a key that takes no press.
        expect(dead.other).toBeGreaterThanOrEqual(3);
        expect(dead.other).toBeLessThan(live.other);
    });

    it('keeps the chosen and the refused key apart under forced colours', () => {
        const { key } = renderPickOne({ deadReason: 'Turn Saturation on first' });

        expect(key('2×')).toHaveClass('forced-colors:text-[CanvasText]');
        expect(key('Off')).toHaveClass('forced-colors:text-[GrayText]');
    });
});
