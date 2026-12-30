import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { DawSwatchButton } from '../DawSwatchButton';
import { DawSwatchRow } from '../DawSwatchRow';

describe('DawSwatchButton', () => {
    it('should set background color and active ring', () => {
        const onClick = vi.fn();
        render(<DawSwatchButton color="#112233" active onClick={onClick} aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveStyle({ backgroundColor: '#112233' });
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalled();
    });

    const swatchClasses = (active: boolean): string[] => {
        const { unmount } = render(<DawSwatchButton color="#112233" active={active} aria-label="ring" />);
        const classes = screen.getByRole('button', { name: 'ring' }).className.split(' ');
        unmount();
        return classes;
    };

    // The classes in force for the chip's own pressed state, with the `aria-pressed` variants resolved.
    const rowChipClasses = (chosen: boolean): string[] => {
        const { unmount } = render(
            <DawSwatchRow
                colors={[{ value: '#112233', label: 'chip' }]}
                value={chosen ? '#112233' : undefined}
                onChange={vi.fn()}
            />
        );
        const chip = screen.getByRole('button', { name: 'chip' });
        const pressed = chip.getAttribute('aria-pressed') === 'true';
        const holds = pressed ? 'aria-pressed:' : 'not-aria-pressed:';
        const fails = pressed ? 'not-aria-pressed:' : 'aria-pressed:';
        const classes = chip.className
            .split(' ')
            .filter((name) => !name.startsWith(fails))
            .map((name) => (name.startsWith(holds) ? name.slice(holds.length) : name));
        unmount();
        return classes;
    };

    const chosenToken = (pattern: RegExp, chosenClasses: string[]): string => {
        const classes = chosenClasses.join(' ');
        const token = pattern.exec(classes)?.[1];
        if (!token) {
            throw new Error(`no class matching ${pattern.source} in ${classes}`);
        }
        return token;
    };

    const ringColor = (theme: Theme, classes = swatchClasses(true)): string =>
        readThemeToken(theme, `--color-${chosenToken(/(?:^| )ring-(swatch-[\w-]+)/, classes)}`);

    const gapColor = (theme: Theme, classes = swatchClasses(true)): string =>
        readThemeToken(theme, chosenToken(/(?:^| )ring-offset-\((--[\w-]+)\)/, classes));

    const menuGrounds = ['--surface-plate-top', '--surface-base'];

    it.each(THEMES.flatMap((theme) => menuGrounds.map((ground) => ({ theme, ground }))))(
        'gives the chosen ring at least 3:1 on the menu’s $ground in the $theme theme',
        ({ theme, ground }) => {
            expect(contrastRatio(ringColor(theme), readThemeToken(theme, ground))).toBeGreaterThanOrEqual(3);
        }
    );

    it.each(menuGrounds)('keeps the chosen ring at most 3.2:1 on the menu’s %s in the dark theme', (ground) => {
        expect(contrastRatio(ringColor('dark'), readThemeToken('dark', ground))).toBeLessThanOrEqual(3.2);
    });

    it.each(THEMES)('gives the chosen ring at least 3:1 against its gap colour in the %s theme', (theme) => {
        expect(contrastRatio(ringColor(theme), gapColor(theme))).toBeGreaterThanOrEqual(3);
    });

    it('gives a chosen swatch the ring, a 1px gap and the gap colour together', () => {
        const together = ['ring-2', 'ring-swatch-ring', 'ring-offset-1', 'ring-offset-(--surface-plate-top)'];

        expect(swatchClasses(true)).toEqual(expect.arrayContaining(together));
    });

    it.each([
        { state: 'a chosen', active: true, hoverRing: [] },
        { state: 'an unchosen', active: false, hoverRing: ['hover:ring-1', 'hover:ring-foreground/30'] },
    ])('gives $state swatch the hover ring classes $hoverRing', ({ active, hoverRing }) => {
        expect(swatchClasses(active).filter((name) => name.startsWith('hover:ring'))).toEqual(hoverRing);
    });

    const CHOSEN_SHADOW = /shadow-\[inset_0_0_0_1\.5px_var\((--[\w-]+)\),inset_0_0_0_4px_var\((--[\w-]+)\)\]/;

    // The two colours of a chosen chip of the swatch row: the line at its edge and the gap inside it.
    const chosenChipColors = (theme: Theme): { line: string; gap: string } => {
        const classes = rowChipClasses(true).join(' ');
        const [, line, gap] = CHOSEN_SHADOW.exec(classes) ?? [];
        if (!line || !gap) {
            throw new Error(`no chosen shadow in ${classes}`);
        }
        return { line: readThemeToken(theme, line), gap: readThemeToken(theme, gap) };
    };

    it('gives only a chosen chip of the swatch row the inner line and gap', () => {
        expect(rowChipClasses(true).join(' ')).toMatch(CHOSEN_SHADOW);
        expect(rowChipClasses(false).filter((name) => name.startsWith('shadow-'))).toEqual([
            'shadow-[inset_0_0_0_1px_var(--color-choice-idle)]',
        ]);
    });

    it.each([
        { state: 'a chosen', chosen: true, hoverRing: [] },
        { state: 'an unchosen', chosen: false, hoverRing: ['hover:ring-1', 'hover:ring-foreground/30'] },
    ])('gives $state chip of the swatch row the hover ring classes $hoverRing', ({ chosen, hoverRing }) => {
        expect(rowChipClasses(chosen).filter((name) => name.startsWith('hover:ring'))).toEqual(hoverRing);
    });

    it.each(THEMES)(
        'gives the swatch row’s chosen line at least 3:1 on its gap and the menu ground in the %s theme',
        (theme) => {
            const { line, gap } = chosenChipColors(theme);
            const against = [gap, ...menuGrounds.map((name) => readThemeToken(theme, name))];

            for (const ground of against) {
                expect(contrastRatio(line, ground)).toBeGreaterThanOrEqual(3);
            }
        }
    );

    it('exposes aria-pressed reflecting the active state', () => {
        // The swatch's selected state was only visual (a CSS ring); aria-pressed
        // makes it DOM-observable so a test or AT can tell which swatch is active.
        const { rerender } = render(<DawSwatchButton color="#112233" active aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveAttribute('aria-pressed', 'true');

        rerender(<DawSwatchButton color="#112233" aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveAttribute('aria-pressed', 'false');
    });
});
