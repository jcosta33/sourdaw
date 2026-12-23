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
        expect(button).not.toHaveClass('daw-key');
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

    it('leaves a segment flat at rest and lights it from each selection attribute', () => {
        render(
            <>
                <Button type="button" variant="segment">
                    Rest
                </Button>
                <Button type="button" variant="segment" aria-pressed>
                    Pressed
                </Button>
                <Button type="button" variant="segment" role="radio" aria-checked="true">
                    Checked
                </Button>
                <Button type="button" variant="segment" role="tab" aria-selected>
                    Selected
                </Button>
                <Button type="button" variant="segment" aria-expanded>
                    Expanded
                </Button>
            </>
        );

        for (const name of ['Rest', 'Expanded']) {
            const button = screen.getByRole('button', { name });
            expect(button).toHaveClass('border-transparent', 'text-text-secondary');
            expect(button).not.toHaveClass('daw-key-on');
            expect(button).not.toHaveClass('daw-key');
        }
        for (const button of [
            screen.getByRole('button', { name: 'Pressed' }),
            screen.getByRole('radio', { name: 'Checked' }),
            screen.getByRole('tab', { name: 'Selected' }),
        ]) {
            expect(button).toHaveClass('daw-key-on', 'text-text-primary');
            expect(button).not.toHaveClass('border-transparent');
        }
    });

    it.each([
        { 'aria-pressed': true },
        { 'aria-pressed': 'true' },
        { 'aria-checked': true },
        { 'aria-selected': 'true' },
        { 'aria-current': true },
        { 'aria-current': 'page' },
        { 'aria-current': 'step' },
    ] as const)('raises a row marked %o', (selection) => {
        render(
            <Button type="button" variant="row" {...selection}>
                Line
            </Button>
        );

        const row = screen.getByRole('button', { name: 'Line' });
        expect(row).toHaveClass('bg-surface-raised', 'text-text-primary');
        expect(row).not.toHaveClass('hover:bg-surface-panel');
    });

    it.each([
        {},
        { 'aria-pressed': false },
        { 'aria-pressed': 'mixed' },
        { 'aria-current': false },
        { 'aria-current': 'false' },
        { 'aria-expanded': true },
    ] as const)('leaves a row marked %o at rest with a hover surface', (selection) => {
        render(
            <Button type="button" variant="row" {...selection}>
                Line
            </Button>
        );

        const row = screen.getByRole('button', { name: 'Line' });
        expect(row).not.toHaveClass('bg-surface-raised');
        expect(row).toHaveClass('hover:bg-surface-panel', 'w-full', 'justify-start');
    });

    it('gives a row a minimum height in place of a fixed one', () => {
        render(
            <Button type="button" variant="row">
                Line
            </Button>
        );

        const row = screen.getByRole('button', { name: 'Line' });
        expect(row).toHaveClass('h-auto', 'min-h-7');
        expect(row).not.toHaveClass('h-7');
    });

    it('takes fullWidth and grow without handing them to the DOM', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        render(
            <>
                <Button type="button" fullWidth>
                    Wide
                </Button>
                <Button type="button" grow>
                    Growing
                </Button>
            </>
        );

        expect(screen.getByRole('button', { name: 'Wide' })).toHaveClass('w-full');
        expect(screen.getByRole('button', { name: 'Growing' })).toHaveClass('flex-1');
        expect(error).not.toHaveBeenCalled();
        error.mockRestore();
    });

    it('draws an inline link with neither height nor padding', () => {
        render(
            <Button type="button" variant="link" size="inline">
                Forget
            </Button>
        );

        const link = screen.getByRole('button', { name: 'Forget' });
        expect(link).toHaveClass('underline', 'text-text-secondary', 'text-[11px]', 'p-0', 'gap-1');
        expect(link.className).not.toMatch(/(?:^|\s)h-\d/u);
    });

    it('turns a ghost-danger red under the pointer without filling it', () => {
        render(
            <Button type="button" variant="ghost-danger">
                Remove
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Remove' });
        expect(button).toHaveClass('text-text-secondary', 'hover:text-state-danger');
        expect(button.className).not.toMatch(/hover:bg-/u);
    });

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
