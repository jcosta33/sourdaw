import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { Button } from '../button';

describe('Button', () => {
    it('should render as a button with default data attributes', () => {
        render(<Button type="button">Save</Button>);
        const button = screen.getByRole('button', { name: 'Save' });
        expect(button).toHaveAttribute('data-slot', 'button');
        expect(button).toHaveAttribute('data-variant', 'default');
        expect(button).toHaveAttribute('data-size', 'default');
    });

    it('should apply variant and size data attributes', () => {
        render(
            <Button type="button" variant="destructive" size="sm">
                Delete
            </Button>
        );
        const button = screen.getByRole('button');
        expect(button).toHaveAttribute('data-variant', 'destructive');
        expect(button).toHaveAttribute('data-size', 'sm');
    });

    it('should apply bare variant and size without the default surface', () => {
        render(
            <Button type="button" variant="bare" size="bare" className="text-[7px]">
                Close
            </Button>
        );
        const button = screen.getByRole('button', { name: 'Close' });
        expect(button).toHaveAttribute('data-variant', 'bare');
        expect(button).toHaveAttribute('data-size', 'bare');
        expect(button.className).toContain('text-[7px]');
        expect(button.className).not.toContain('daw-key');
    });

    it('gives the xs size both its text size and its icon size', () => {
        render(
            <Button type="button" size="xs">
                Small
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Small' });
        expect(button).toHaveClass('text-[11px]');
        expect(button).toHaveClass("[&_svg:not([class*='size-'])]:size-3");
    });

    it.each(['danger', 'destructive'] as const)(
        'takes the mixed key label on a lit %s button and stays in the danger colour at rest',
        (variant) => {
            render(
                <Button type="button" variant={variant}>
                    Remove
                </Button>
            );

            const button = screen.getByRole('button', { name: 'Remove' });
            expect(button).toHaveClass(
                'text-state-danger',
                'active:text-key-label',
                'aria-pressed:text-key-label',
                'aria-checked:text-key-label',
                'aria-selected:text-key-label'
            );
            expect(button).not.toHaveClass('text-key-label');
        }
    );

    it('should forward an explicit menuitem role', () => {
        render(
            <Button type="button" variant="bare" size="bare" role="menuitem">
                New Project
            </Button>
        );
        expect(screen.getByRole('menuitem', { name: /New Project/i })).toBeTruthy();
    });

    it('uses a theme-aware foreground for secondary buttons', () => {
        render(
            <Button type="button" variant="secondary">
                Selected
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Selected' });
        expect(button).toHaveClass('text-text-primary');
        expect(button.className).not.toContain('text-white');
    });

    it('keeps primary actions readable in every state with semantic tokens', () => {
        render(
            <Button type="button" variant="primary">
                Generate MIDI
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Generate MIDI' });
        expect(button).toHaveAttribute('data-variant', 'primary');
        expect(button).toHaveClass('bg-primary');
        expect(button).toHaveClass('text-primary-foreground');
        expect(button.className).not.toContain('daw-key');
        expect(button.className).not.toContain('text-white');
        expect(button).toHaveClass('disabled:bg-surface-inset');
        expect(button).toHaveClass('disabled:text-text-secondary');
        expect(button).toHaveClass('disabled:opacity-100');
    });

    it.each(['ghost', 'outline'] as const)('keeps %s text primary while its inset surface is active', (variant) => {
        render(
            <Button type="button" variant={variant}>
                Press
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Press' });
        expect(button).toHaveClass('text-text-secondary');
        expect(button).toHaveClass('active:daw-key-on');
        expect(button).toHaveClass('active:text-text-primary');
    });

    it.each(['secondary', 'ghost'] as const)(
        'leaves a pressed %s button the text colour its caller gave',
        (variant) => {
            render(
                <Button type="button" variant={variant} aria-pressed className="text-accent-mint">
                    Solo
                </Button>
            );

            const button = screen.getByRole('button', { name: 'Solo' });
            const restingAndOnColours = Array.from(button.classList).filter((name) =>
                /^(?:aria-(?:pressed|checked|selected):)?text-(?!\[11px\]$|xs$)/u.test(name)
            );
            expect(restingAndOnColours).toEqual(['text-accent-mint']);
        }
    );

    it('should forward click handlers', () => {
        const onClick = vi.fn();
        render(
            <Button type="button" onClick={onClick}>
                Tap
            </Button>
        );
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
