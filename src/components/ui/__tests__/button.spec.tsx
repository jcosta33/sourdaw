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

    it('keeps a destructive button in the danger colour on and off, and puts that colour in its lamp', () => {
        render(
            <Button type="button" variant="destructive">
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
    });

    it.each([
        { size: 'default', lamp: 'daw-lamp' },
        { size: 'xs', lamp: 'daw-lamp' },
        { size: 'sm', lamp: 'daw-lamp' },
        { size: 'bar', lamp: 'daw-lamp' },
        { size: 'icon', lamp: 'daw-lamp-over' },
        { size: 'icon-xs', lamp: 'aria-pressed:daw-lamp-icon' },
        { size: 'icon-sm', lamp: 'aria-pressed:daw-lamp-icon' },
        { size: 'icon-transport', lamp: 'aria-pressed:daw-lamp-icon' },
        { size: 'icon-wide', lamp: 'aria-pressed:daw-lamp-icon' },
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

    it.each(['default', 'destructive', 'ghost'] as const)(
        'draws a %s bar key 26px high with 12px words and 9px sides',
        (variant) => {
            render(
                <Button type="button" variant={variant} size="bar" aria-pressed={false}>
                    Follow
                </Button>
            );

            expect(screen.getByRole('button', { name: 'Follow' })).toHaveClass('h-[26px]', 'text-dense', 'px-[9px]');
        }
    );

    // A dot would push the icon of a small key off centre, so these light the icon, and only while on.
    it.each(
        (['icon-xs', 'icon-sm', 'icon-wide'] as const).flatMap((size) =>
            (['default', 'ghost'] as const).flatMap((variant) =>
                [false, true].map((pressed) => ({ size, variant, pressed }))
            )
        )
    )('gives a $variant $size key no dot and a lit icon only while on (on: $pressed)', ({ size, variant, pressed }) => {
        render(
            <Button type="button" variant={variant} size={size} aria-pressed={pressed} aria-label="Loop">
                <svg />
            </Button>
        );
        const button = screen.getByRole('button', { name: 'Loop', pressed });

        expect(button.className).not.toMatch(/(?:^|\s)daw-lamp/u);
        // The one rule that lights the icon waits for the pressed state.
        expect(button).toHaveClass('aria-pressed:daw-lamp-icon');
        expect(button).not.toHaveClass('daw-lamp-icon');
    });

    // No state a key passes through may recolour the icon over the lamp's tone, or move the tone.
    it.each(['default', 'ghost', 'destructive'] as const)(
        'leaves the lit icon of a %s key alone under the pointer, held and with keyboard focus',
        (variant) => {
            render(
                <Button type="button" variant={variant} size="icon-sm" aria-pressed aria-label="Loop">
                    <svg />
                </Button>
            );
            const classes = Array.from(screen.getByRole('button', { name: 'Loop' }).classList);
            const inState = classes.filter((name) => /^(?:hover|active|focus-visible):/u.test(name));

            expect(inState.length).toBeGreaterThan(0);
            expect(inState.filter((name) => /--lamp|\[&_svg\]:!?text-|daw-lamp/u.test(name))).toEqual([]);
        }
    );

    it.each(['default', 'ghost'] as const)('gives a %s key with something open no tint', (variant) => {
        render(
            <Button type="button" variant={variant} size="icon-sm" aria-expanded aria-label="More">
                <svg />
            </Button>
        );
        const classes = Array.from(screen.getByRole('button', { name: 'More' }).classList);

        expect(classes.filter((name) => name.includes('daw-lamp-icon'))).toEqual([
            'aria-pressed:daw-lamp-icon',
            '[&[role=switch][aria-checked=true]]:daw-lamp-icon',
            '[&[role=checkbox][aria-checked=true]]:daw-lamp-icon',
        ]);
    });

    // A toggle is `ghost` off and `default` on, so anything that differs in its box moves its neighbours.
    it.each(
        (['default', 'xs', 'sm', 'bar', 'icon', 'icon-xs', 'icon-sm', 'icon-wide'] as const).flatMap((size) =>
            [undefined, 'px-2'].map((className) => ({ size, className }))
        )
    )('keeps a $size key with $className the same width when it is turned on', ({ size, className }) => {
        render(
            <>
                <Button type="button" variant="ghost" size={size} className={className} aria-pressed={false}>
                    Fold
                </Button>
                <Button type="button" variant="default" size={size} className={className} aria-pressed>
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

    it('uses a theme-aware foreground for default buttons', () => {
        render(
            <Button type="button" variant="default">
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
        expect(button).toHaveClass('disabled:text-label-unavailable');
        expect(button).toHaveClass('disabled:opacity-100');
    });

    it.each(['ghost', 'default'] as const)('keeps %s text primary while its inset surface is active', (variant) => {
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

    it('leaves a segment flat at rest and fills it quietly from each selection attribute', () => {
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
                'hover:bg-choice-fill-hover',
                'active:bg-choice-fill',
                'active:text-choice'
            );
            expect(button).not.toHaveClass('daw-recess');
            expect(button).not.toHaveClass('bg-choice-fill');
            expect(button).not.toHaveClass('daw-forced-on');
            expect(button).not.toHaveClass('daw-key-on');
            expect(button).not.toHaveClass('active:daw-key-on');
            expect(button).not.toHaveClass('daw-key');
        }
        for (const button of [
            screen.getByRole('button', { name: 'Pressed' }),
            screen.getByRole('radio', { name: 'Checked' }),
            screen.getByRole('tab', { name: 'Selected' }),
        ]) {
            expect(button).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
            expect(button).not.toHaveClass('hover:bg-choice-fill-hover');
            expect(button).not.toHaveClass('daw-key-on');
            expect(button).not.toHaveClass('active:daw-key-on');
        }
        // No border in either state, so the face reaches the key's edge and choosing a key moves nothing.
        for (const button of screen.getAllByText(/^(?:Rest|Pressed|Checked|Selected|Expanded)$/u)) {
            expect(button).not.toHaveClass('border');
            expect(button).not.toHaveClass('border-transparent');
        }
    });

    it('lays a panel segment flat, with a quiet fill on the chosen one and half of it under the pointer', () => {
        render(
            <>
                <Button type="button" variant="segment" size="panel-segment">
                    Rest
                </Button>
                <Button type="button" variant="segment" size="panel-segment" aria-pressed>
                    Pressed
                </Button>
                <Button type="button" variant="segment" size="panel-segment" role="radio" aria-checked="true">
                    Checked
                </Button>
            </>
        );

        const rest = screen.getByRole('button', { name: 'Rest' });
        expect(rest).toHaveClass('text-choice-idle', 'hover:bg-choice-fill-hover', 'hover:text-choice', 'rounded-md');
        expect(rest).not.toHaveClass('bg-choice-fill');
        expect(rest).not.toHaveClass('daw-forced-on');
        for (const button of [
            screen.getByRole('button', { name: 'Pressed' }),
            screen.getByRole('radio', { name: 'Checked' }),
        ]) {
            expect(button).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice', 'rounded-md');
            expect(button).not.toHaveClass('hover:bg-choice-fill-hover');
        }
        // Nothing is pressed in, at rest, chosen or held down.
        // Named like a key surface, but `main.css` draws it only while the button is disabled.
        const disabledLook = 'daw-key-quiet';
        for (const button of screen.getAllByText(/^(?:Rest|Pressed|Checked)$/u)) {
            const pressedIn = Array.from(button.classList).filter(
                (name) => name !== disabledLook && /recess|daw-key|shadow-/u.test(name)
            );
            expect(pressedIn).toEqual([]);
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
            expect(button).toHaveClass('text-xs', 'rounded-md');
            for (const other of ['text-[11px]', 'rounded-sm', 'rounded-micro']) {
                expect(button).not.toHaveClass(other);
            }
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
        for (const idle of PICK_ONE_ROW_CLASS_NAMES.idle.split(' ')) {
            expect(row).not.toHaveClass(idle);
        }
        expect(row).not.toHaveClass('hover:bg-surface-raised/60');
    });

    it.each([{}, { 'aria-expanded': true }] as const)(
        'gives a row marked %o, with no chosen state, a bright name and a hover surface',
        (selection) => {
            render(
                <Button type="button" variant="row" {...selection}>
                    Line
                </Button>
            );

            const row = screen.getByRole('button', { name: 'Line' });
            for (const selected of PICK_ONE_ROW_CLASS_NAMES.selected.split(' ')) {
                expect(row).not.toHaveClass(selected);
            }
            expect(row).not.toHaveClass('text-choice-idle');
            expect(row).toHaveClass('text-text-primary', 'hover:bg-surface-raised/60', 'w-full', 'justify-start');
        }
    );

    it.each([
        { 'aria-pressed': false },
        { 'aria-pressed': 'mixed' },
        { 'aria-checked': false },
        { 'aria-selected': false },
        { 'aria-current': false },
        { 'aria-current': 'false' },
    ] as const)('leaves a row marked %o at rest with a hover surface', (selection) => {
        render(
            <Button type="button" variant="row" {...selection}>
                Line
            </Button>
        );

        const row = screen.getByRole('button', { name: 'Line' });
        for (const selected of PICK_ONE_ROW_CLASS_NAMES.selected.split(' ')) {
            expect(row).not.toHaveClass(selected);
        }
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

    it.each([
        { variant: 'default', size: 'panel', lampClass: 'daw-lamp' },
        { variant: 'ghost', size: 'default', lampClass: 'daw-lamp' },
        { variant: 'destructive', size: 'xs', lampClass: 'daw-lamp' },
        { variant: 'default', size: 'icon', lampClass: 'daw-lamp-over' },
    ] as const)('leaves out only the lamp of a $variant $size key asked for none', ({ variant, size, lampClass }) => {
        const keyWith = (lamp?: boolean): Element => {
            const { container, unmount } = render(
                <Button type="button" variant={variant} size={size} lamp={lamp} aria-pressed>
                    Stop
                </Button>
            );
            const key = container.firstElementChild?.cloneNode(true) as Element;
            unmount();
            return key;
        };
        const plain = keyWith();
        const lampless = keyWith(false);

        expect(keyWith(true).outerHTML).toBe(plain.outerHTML);
        expect([...plain.classList]).toContain(lampClass);
        expect([...lampless.classList]).toEqual(Array.from(plain.classList).filter((name) => name !== lampClass));
        expect(lampless).toHaveAttribute('aria-pressed', 'true');
        expect(Array.from(lampless.attributes, (a) => a.name)).toEqual(Array.from(plain.attributes, (a) => a.name));
    });

    it('presses an open default key in with a bright label, and lights no lamp or line', () => {
        render(
            <Button type="button" variant="default" size="icon-xs" aria-expanded>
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
