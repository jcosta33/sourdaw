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
        'keeps a %s button in the danger colour on and off, and puts that colour in its lamp',
        (variant) => {
            render(
                <Button type="button" variant={variant}>
                    Remove
                </Button>
            );

            const button = screen.getByRole('button', { name: 'Remove' });
            // One at a time: a negated list only fails when every class in it is present.
            expect(button).not.toHaveClass('text-key-label');
            expect(button).not.toHaveClass('text-(--key-text)');
            expect(button).toHaveClass(
                'text-state-danger',
                '[--key-light:var(--color-state-danger)]',
                'daw-lamp-tone',
                'daw-lamp'
            );
            expect(button.className).not.toMatch(/:text-(?:key-label|text-primary)/u);
        }
    );

    it.each([
        { size: 'default', lamp: 'daw-lamp' },
        { size: 'xs', lamp: 'daw-lamp' },
        { size: 'sm', lamp: 'daw-lamp' },
        { size: 'lg', lamp: 'daw-lamp' },
        { size: 'icon', lamp: 'daw-lamp-over' },
        { size: 'icon-lg', lamp: 'daw-lamp-over' },
        { size: 'icon-xs', lamp: 'aria-pressed:daw-lamp-line' },
        { size: 'icon-sm', lamp: 'aria-pressed:daw-lamp-line' },
        { size: 'icon-transport', lamp: 'aria-pressed:daw-lamp-line' },
        { size: 'icon-wide', lamp: 'aria-pressed:daw-lamp-line' },
    ] as const)('gives a pressed $size key its lamp', ({ size, lamp }) => {
        render(
            <Button type="button" size={size} aria-pressed aria-label="Loop">
                <svg />
            </Button>
        );

        expect(screen.getByRole('button', { name: 'Loop', pressed: true })).toHaveClass(lamp);
    });

    it('makes the small transport key 24px, the size of the latches beside it', () => {
        render(<Button type="button" size="icon-transport" aria-label="Stop" />);

        expect(screen.getByRole('button', { name: 'Stop' })).toHaveClass('size-6');
    });

    // A dot would push the icon of a small key off centre, so these take the line, and only while on.
    it.each(
        (['icon-xs', 'icon-sm', 'icon-wide'] as const).flatMap((size) =>
            (['default', 'ghost'] as const).flatMap((variant) =>
                [false, true].map((pressed) => ({ size, variant, pressed }))
            )
        )
    )('gives a $variant $size key no dot and a line only while on (on: $pressed)', ({ size, variant, pressed }) => {
        render(
            <Button type="button" variant={variant} size={size} aria-pressed={pressed} aria-label="Loop">
                <svg />
            </Button>
        );
        const button = screen.getByRole('button', { name: 'Loop', pressed });

        expect(button.className).not.toMatch(/(?:^|\s)daw-lamp/u);
        // The one rule that draws the line waits for the pressed state.
        expect(button).toHaveClass('aria-pressed:daw-lamp-line');
    });

    // A toggle is `ghost` off and `secondary` on, so anything that differs in its box moves its neighbours.
    it.each(
        (['default', 'xs', 'sm', 'lg', 'icon', 'icon-xs', 'icon-sm', 'icon-wide'] as const).flatMap((size) =>
            [undefined, 'px-2'].map((className) => ({ size, className }))
        )
    )('keeps a $size key with $className the same width when it is turned on', ({ size, className }) => {
        render(
            <>
                <Button type="button" variant="ghost" size={size} className={className} aria-pressed={false}>
                    Fold
                </Button>
                <Button type="button" variant="secondary" size={size} className={className} aria-pressed>
                    Fold
                </Button>
            </>
        );
        const boxOf = (pressed: boolean): string[] =>
            Array.from(screen.getByRole('button', { name: 'Fold', pressed }).classList)
                .filter((name) => /^(?:p[xytblr]?-|border(?:-|$)|[wh]-|size-|gap-)/u.test(name))
                .toSorted();

        expect(boxOf(false)).toEqual(boxOf(true));
    });

    it('draws a pressed primary button pressed in, unless it is disabled', () => {
        render(
            <Button type="button" variant="primary" aria-pressed>
                Play
            </Button>
        );

        expect(screen.getByRole('button', { name: 'Play', pressed: true })).toHaveClass(
            'enabled:aria-pressed:daw-brass-pressed',
            'disabled:daw-flush'
        );
    });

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
        expect(button).toHaveClass('text-(--key-text)', '[--key-text:var(--color-text-secondary)]');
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
        expect(button).toHaveClass('active:daw-key-on');
        // Ghost changes its text class; a key moves the variable its one text class reads.
        let textClasses = ['text-(--key-text)', 'active:[--key-text:var(--color-text-primary)]'];
        if (variant === 'ghost') {
            textClasses = ['text-text-secondary', 'active:text-text-primary'];
        }
        expect(button).toHaveClass(...textClasses);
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

    it('presses an open secondary key in with a bright label, and lights no lamp or line', () => {
        render(
            <Button type="button" variant="secondary" size="icon-xs" aria-expanded>
                Snapshots
            </Button>
        );
        render(
            <Button type="button" variant="ghost" size="xs" aria-expanded={false}>
                Closed
            </Button>
        );

        const open = screen.getByRole('button', { name: 'Snapshots' });
        expect(open).toHaveAttribute('aria-expanded', 'true');
        expect(open).toHaveClass('aria-expanded:daw-key-on', 'aria-expanded:[--key-text:var(--color-text-primary)]');
        expect(Array.from(open.classList).filter((name) => name.startsWith('aria-expanded:daw-lamp'))).toEqual([]);
        expect(screen.getByRole('button', { name: 'Closed' })).not.toHaveClass('aria-expanded:daw-key-on');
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
