import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { contrastRatio, readThemeToken } from '#/styles/testing/themeTokens';

import { DawSwatchButton } from '../DawSwatchButton';

describe('DawSwatchButton', () => {
    it('should set background color and active ring', () => {
        const onClick = vi.fn();
        render(<DawSwatchButton color="#112233" active onClick={onClick} aria-label="c1" />);
        expect(screen.getByRole('button', { name: 'c1' })).toHaveStyle({ backgroundColor: '#112233' });
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalled();
    });

    const ringToken = (): string => {
        const { unmount } = render(<DawSwatchButton color="#112233" active aria-label="ring" />);
        const classes = screen.getByRole('button', { name: 'ring' }).className;
        const [, name] = /(?:^| )ring-(swatch-[\w-]+)/.exec(classes) ?? [];
        expect(classes).toContain('ring-offset-1');
        unmount();
        if (!name) {
            throw new Error(`no ring token in ${classes}`);
        }
        return `--color-${name}`;
    };

    it.each(['--surface-plate-top', '--surface-base'])(
        'rings the chosen swatch just above 3:1 on the menu’s %s in the dark theme',
        (surface) => {
            const ratio = contrastRatio(readThemeToken('dark', ringToken()), readThemeToken('dark', surface));

            expect(ratio).toBeGreaterThanOrEqual(3);
            expect(ratio).toBeLessThanOrEqual(3.2);
        }
    );

    it('leaves the chosen ring as it was in the light theme', () => {
        expect(readThemeToken('light', ringToken())).toBe('color-mix(in oklab, #fff 85%, transparent)');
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
