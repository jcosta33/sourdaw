import { type ComponentProps } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { PICK_ONE_ROW_CLASS_NAMES } from '../../daw/rowState';
import { Button } from '../button';

/** Compile-time cases: the type check fails here if a boxed look ever takes the unpadded `inline` size. */
function exerciseInlineSize(): void {
    // @ts-expect-error -- the inline size needs the link look named.
    void ({ size: 'inline' } satisfies ComponentProps<typeof Button>);
    // @ts-expect-error -- the default look does not take the inline size.
    void ({ variant: 'default', size: 'inline' } satisfies ComponentProps<typeof Button>);
    void ({ variant: 'link', size: 'inline' } satisfies ComponentProps<typeof Button>);
    void ({ variant: 'link', size: 'default' } satisfies ComponentProps<typeof Button>);
}

describe('Button', () => {
    it('takes the inline size only with the link look', () => {
        expect(exerciseInlineSize).not.toThrow();
    });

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

    it('takes the mixed key label on a lit destructive button and stays in the danger colour at rest', () => {
        render(
            <Button type="button" variant="destructive">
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
    });

    it('should forward an explicit menuitem role', () => {
        render(
            <Button type="button" variant="bare" size="bare" role="menuitem">
                New Project
            </Button>
        );
        expect(screen.getByRole('menuitem', { name: /New Project/i })).toBeTruthy();
    });

    it('uses a theme-aware foreground for default buttons', () => {
        render(
            <Button type="button" variant="default">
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

    it.each([
        { variant: 'ghost', restingText: 'text-text-secondary' },
        { variant: 'default', restingText: 'text-text-primary' },
    ] as const)('keeps $variant text primary while its inset surface is active', ({ variant, restingText }) => {
        render(
            <Button type="button" variant={variant}>
                Press
            </Button>
        );

        const button = screen.getByRole('button', { name: 'Press' });
        expect(button).toHaveClass(restingText);
        expect(button).toHaveClass('active:daw-key-on');
        expect(button).toHaveClass('active:text-text-primary');
    });

    it.each(['default', 'ghost'] as const)('leaves a pressed %s button the text colour its caller gave', (variant) => {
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
    });

    it('leaves a segment flat at rest and presses it in from each selection attribute', () => {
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
            expect(button).toHaveClass(
                'text-choice-idle',
                'hover:bg-key-hover-bottom',
                'active:daw-recess',
                'active:text-choice'
            );
            expect(button).not.toHaveClass('daw-recess');
            expect(button).not.toHaveClass('daw-forced-on');
            expect(button).not.toHaveClass('daw-key-on', 'active:daw-key-on');
            expect(button).not.toHaveClass('daw-key');
        }
        for (const button of [
            screen.getByRole('button', { name: 'Pressed' }),
            screen.getByRole('radio', { name: 'Checked' }),
            screen.getByRole('tab', { name: 'Selected' }),
        ]) {
            expect(button).toHaveClass('daw-recess', 'daw-forced-on', 'text-choice');
            expect(button).not.toHaveClass('hover:bg-key-hover-bottom');
            expect(button).not.toHaveClass('daw-key-on', 'active:daw-key-on');
        }
        // No border in either state, so the face reaches the key's edge and choosing a key moves nothing.
        for (const button of screen.getAllByText(/^(?:Rest|Pressed|Checked|Selected|Expanded)$/u)) {
            expect(button).not.toHaveClass('border');
            expect(button).not.toHaveClass('border-transparent');
        }
    });

    it.each(['default', 'xs', 'sm'] as const)('gives a %s segment one label size, weight and corner', (size) => {
        render(
            <>
                <Button type="button" variant="segment" size={size}>
                    Rest
                </Button>
                <Button type="button" variant="segment" size={size} aria-pressed>
                    Chosen
                </Button>
            </>
        );

        for (const button of screen.getAllByRole('button')) {
            expect(button).toHaveClass('text-xs', 'font-[450]', 'rounded-md');
            expect(button).not.toHaveClass('text-[11px]', 'font-medium', 'rounded-sm', 'rounded-micro');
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
    ] as const)('presses a row marked %o', (selection) => {
        render(
            <Button type="button" variant="row" {...selection}>
                Line
            </Button>
        );

        const row = screen.getByRole('button', { name: 'Line' });
        expect(row).toHaveClass(...PICK_ONE_ROW_CLASS_NAMES.selected.split(' '));
        expect(row).not.toHaveClass(...PICK_ONE_ROW_CLASS_NAMES.idle.split(' '));
        expect(row).not.toHaveClass('hover:bg-surface-raised/60');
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
        expect(row).not.toHaveClass(...PICK_ONE_ROW_CLASS_NAMES.selected.split(' '));
        expect(row).toHaveClass(...PICK_ONE_ROW_CLASS_NAMES.idle.split(' '), 'hover:bg-surface-raised/60');
        expect(row).toHaveClass('w-full', 'justify-start');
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
