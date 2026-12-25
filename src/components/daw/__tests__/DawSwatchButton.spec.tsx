import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';

import { DawSwatchButton } from '../DawSwatchButton';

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

    const chosenToken = (pattern: RegExp): string => {
        const classes = swatchClasses(true).join(' ');
        const token = pattern.exec(classes)?.[1];
        if (!token) {
            throw new Error(`no class matching ${pattern.source} in ${classes}`);
        }
        return token;
    };

    const ringColor = (theme: Theme): string =>
        readThemeToken(theme, `--color-${chosenToken(/(?:^| )ring-(swatch-[\w-]+)/)}`);

    const gapColor = (theme: Theme): string =>
        readThemeToken(theme, chosenToken(/(?:^| )ring-offset-\((--[\w-]+)\)/));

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

    it('exposes aria-pressed reflecting the active state', () => {
        // The swatch's selected state was only visual (a CSS ring); aria-pressed
        // makes it DOM-observable so a test or AT can tell which swatch is active.
        const { rerender } = render(<DawSwatchButton color="#112233" active aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveAttribute('aria-pressed', 'true');

        rerender(<DawSwatchButton color="#112233" aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveAttribute('aria-pressed', 'false');
    });
});
