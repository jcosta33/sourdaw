import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { DawPluginChip } from '../DawPluginChip';

describe('DawPluginChip', () => {
    it('should render active tone and click', () => {
        const onClick = vi.fn();
        render(
            <DawPluginChip active tone="cyan" onClick={onClick}>
                Edit
            </DawPluginChip>
        );
        expect(screen.getByRole('button', { name: 'Edit' })).toHaveClass(
            '[--key-light:var(--color-accent-cyan)]',
            'daw-lamp-tone',
            'daw-lamp',
            'text-text-primary'
        );
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalled();
    });

    it('lets caller colours dress a working chip and not an unusable one', () => {
        const callerColours = 'text-surface-raised bg-lit border-lit hover:bg-lit hover:text-lit hover:border-lit';
        render(
            <>
                <DawPluginChip active tone="amber" className={callerColours}>
                    Overridden
                </DawPluginChip>
                <DawPluginChip aria-disabled className={callerColours}>
                    Gated key
                </DawPluginChip>
                <DawPluginChip choice aria-disabled className={callerColours}>
                    Gated choice
                </DawPluginChip>
                <DawPluginChip choice active aria-disabled className={callerColours}>
                    Gated chosen
                </DawPluginChip>
            </>
        );

        const working = screen.getByRole('button', { name: 'Overridden' });
        expect(working).toHaveClass('text-surface-raised', 'bg-lit', 'hover:bg-lit');
        expect(working).not.toHaveClass('text-text-primary');

        for (const name of ['Gated key', 'Gated choice']) {
            const gated = screen.getByRole('button', { name });
            expect(gated).toHaveClass('text-label-unavailable', 'bg-transparent', 'hover:bg-transparent');
        }
        expect(screen.getByRole('button', { name: 'Gated chosen' })).toHaveClass(
            'text-(--quiet-label)',
            'bg-choice-fill',
            'hover:bg-choice-fill'
        );
        for (const name of ['Gated key', 'Gated choice', 'Gated chosen']) {
            const gated = screen.getByRole('button', { name });
            for (const callerColour of callerColours.split(' ')) {
                expect(gated).not.toHaveClass(callerColour);
            }
        }
    });

    it('keeps a thick GrayText foot on an unusable chip that is on, under forced colours', () => {
        render(
            <DawPluginChip active disabled>
                Held
            </DawPluginChip>
        );

        expect(screen.getByRole('button', { name: 'Held' })).toHaveClass(
            'daw-forced-on',
            'forced-colors:after:bg-[GrayText]!'
        );
    });

    it('uses theme-aware surface and foreground roles for an active neutral chip', () => {
        render(<DawPluginChip active>Enabled</DawPluginChip>);

        const chip = screen.getByRole('button', { name: 'Enabled' });
        expect(chip).toHaveClass('daw-key-on', 'text-text-primary');
        expect(chip.className).not.toContain('text-white');
    });

    it('presses an on/off chip that is off into the recess while held, with the bright label', () => {
        const { container } = render(<DawPluginChip>Edit</DawPluginChip>);

        expect(container.querySelector('button')).toHaveClass('active:daw-key-on', 'active:text-text-primary');
    });

    it.each([
        { name: 'choice', props: { choice: true } },
        { name: 'radio', props: { role: 'radio', 'aria-checked': false } },
    ])('never presses a $name in, and lights its hover fill instead', ({ props }) => {
        const { container } = render(<DawPluginChip {...props}>Edit</DawPluginChip>);
        const chip = container.querySelector('button');

        expect(chip).not.toHaveClass('active:daw-key-on');
        expect(chip).toHaveClass('hover:bg-choice-fill-hover', 'hover:text-text-primary');
    });

    it('lies a chosen choice flat on the choice fill, without a key or a lamp', () => {
        render(
            <DawPluginChip choice active tone="amber">
                Plate
            </DawPluginChip>
        );

        const chip = screen.getByRole('button', { name: 'Plate' });
        expect(chip).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(chip).not.toHaveClass('daw-key-on');
        expect(chip).not.toHaveClass('daw-key');
        expect(chip).not.toHaveClass('daw-lamp');
    });

    it('keeps a chosen radio flat on the choice fill under forced colours', () => {
        render(
            <DawPluginChip role="radio" active aria-checked={true}>
                Plate
            </DawPluginChip>
        );

        expect(screen.getByRole('radio', { name: 'Plate' })).toHaveClass(
            'bg-choice-fill',
            'daw-forced-on',
            'text-choice'
        );
    });

    it.each([true, false])('draws a choice chip with no lamp and no tone (active=%s)', (active) => {
        const consoleError = vi.spyOn(console, 'error');
        render(
            <DawPluginChip choice active={active} tone="amber">
                Plate
            </DawPluginChip>
        );

        const chip = screen.getByRole('button', { name: 'Plate' });
        expect(chip).toHaveClass(active ? 'text-choice' : 'text-choice-idle');
        expect(chip).not.toHaveClass('daw-lamp');
        expect(chip.className).not.toContain('daw-lamp-tone');
        expect(chip.className).not.toContain('key-light');
        expect(chip).toHaveAttribute('aria-pressed', String(active));
        expect(chip).not.toHaveAttribute('choice');
        // React reports a prop it cannot put on the element instead of setting it.
        expect(consoleError).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it('keeps the lamp on a chip that is not one of several', () => {
        render(<DawPluginChip active={false}>Freeze</DawPluginChip>);

        expect(screen.getByRole('button', { name: 'Freeze' })).toHaveClass('daw-lamp');
    });

    it('gives an inert chip no pressed look', () => {
        render(<DawPluginChip aria-disabled>Edit</DawPluginChip>);

        expect(screen.getByRole('button', { name: 'Edit' }).className).not.toContain('active:');
    });

    it.each([false, true])("draws the chip's keyboard focus ring (active=%s)", (active) => {
        render(<DawPluginChip active={active}>Edit</DawPluginChip>);

        expect(screen.getByRole('button', { name: 'Edit' })).toHaveClass(
            'focus:outline-none',
            'focus-visible:ring-1',
            'focus-visible:ring-ring'
        );
    });

    it('reports a pressed state only when the caller declares one', () => {
        render(
            <>
                <DawPluginChip active>Selected</DawPluginChip>
                <DawPluginChip active={false}>Unselected</DawPluginChip>
                <DawPluginChip>Unstated</DawPluginChip>
                <DawPluginChip aria-pressed={true}>Explicitly pressed</DawPluginChip>
                <DawPluginChip active aria-pressed={false}>
                    Explicitly unpressed
                </DawPluginChip>
            </>
        );

        expect(screen.getByRole('button', { name: 'Selected' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Unselected' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', { name: 'Unstated' })).not.toHaveAttribute('aria-pressed');
        // Only a caller-supplied value can distinguish a spread-order
        // regression: the computed value is absent here, so `{...props}` must
        // still land after it for this to stay pressed.
        expect(screen.getByRole('button', { name: 'Explicitly pressed' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Explicitly unpressed' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('omits computed pressed state from active and inactive radios', () => {
        render(
            <>
                <DawPluginChip role="radio" active aria-checked={true}>
                    Selected radio
                </DawPluginChip>
                <DawPluginChip role="radio" active={false} aria-checked={false}>
                    Unselected radio
                </DawPluginChip>
            </>
        );

        const selected = screen.getByRole('radio', { name: 'Selected radio' });
        const unselected = screen.getByRole('radio', { name: 'Unselected radio' });
        expect(selected).toHaveAttribute('aria-checked', 'true');
        expect(selected).not.toHaveAttribute('aria-pressed');
        expect(unselected).toHaveAttribute('aria-checked', 'false');
        expect(unselected).not.toHaveAttribute('aria-pressed');
    });

    /**
     * An `aria-disabled` chip has to *look* different from a live one.
     *
     * The disabled styling used to be keyed on the native `disabled` attribute
     * alone, while every gated chip in the app is marked with `aria-disabled`
     * so it stays focusable and can carry its own explanation. The two never
     * met: a gated chip rendered pixel-identical to a live one and quietly ate
     * the click. Both the Dutch Oven's `GatedChip` and Gluten's `ToggleChip`
     * were affected.
     *
     * Asserted as a *comparison* rather than against a class name. The house
     * rule forbids asserting on styling hooks, and rightly — a Tailwind
     * substring breaks on every theme change and proves nothing about what a
     * user sees. "These two must not render identically" survives a rewrite of
     * the styling and is the actual claim.
     */
    it.each([
        [true, true],
        [true, 'true'],
        [false, true],
        [false, 'true'],
    ] as const)('renders an inert chip differently from a live one (active=%s, aria-disabled=%s)', (active, marker) => {
        const { container } = render(
            <>
                <DawPluginChip active={active} aria-disabled={marker} title="Inert here.">
                    Gated
                </DawPluginChip>
                <DawPluginChip active={active}>Live</DawPluginChip>
            </>
        );

        const [gated, live] = [...container.querySelectorAll('button')];
        expect(gated?.className).not.toBe(live?.className);
    });

    /**
     * An unusable chip must not answer the pointer. jsdom applies no CSS, so the live chip's own hover and pressed
     * classes stand for that answer, and none of them may remain. Only a chip that is off has any.
     */
    it.each([
        { kind: 'key', props: {} },
        { kind: 'choice', props: { choice: true } },
    ])('drops the live $kind chip’s hover affordance rather than only dimming it', ({ props }) => {
        const { container } = render(
            <>
                <DawPluginChip {...props} aria-disabled title="Inert here.">
                    Gated
                </DawPluginChip>
                <DawPluginChip {...props}>Live</DawPluginChip>
            </>
        );

        const [gated, live] = [...container.querySelectorAll('button')];
        const pointerClasses = (live?.className ?? '').split(/\s+/).filter((name) => /^(?:hover|active):/u.test(name));
        const gatedClasses = new Set((gated?.className ?? '').split(/\s+/));

        expect(pointerClasses.length).toBeGreaterThan(0);
        expect(pointerClasses.filter((name) => gatedClasses.has(name))).toEqual([]);
    });

    it('keeps an aria-disabled chip focusable and titled, and draws it unavailable without fading', () => {
        render(
            <DawPluginChip aria-disabled title="Inert here.">
                Gated
            </DawPluginChip>
        );

        const chip = screen.getByRole('button', { name: 'Gated' });
        chip.focus();

        expect(chip).toHaveFocus();
        expect(chip).toHaveAttribute('title', 'Inert here.');
        expect(chip).toHaveClass('text-label-unavailable');
        expect(chip.className).not.toContain('opacity-');
    });

    it('keeps the chosen label of an unusable chip readable', () => {
        render(
            <DawPluginChip choice active disabled>
                Chosen
            </DawPluginChip>
        );

        const chip = screen.getByRole('button', { name: 'Chosen' });

        expect(chip).toHaveClass('text-(--quiet-label)', 'bg-choice-fill', 'forced-colors:text-[CanvasText]');
        expect(chip).not.toHaveClass('text-label-unavailable', 'forced-colors:text-[GrayText]');
    });

    it('treats aria-disabled="false" as live', () => {
        const { container } = render(
            <>
                <DawPluginChip aria-disabled="false">Explicitly live</DawPluginChip>
                <DawPluginChip>Live</DawPluginChip>
            </>
        );

        const [explicit, live] = [...container.querySelectorAll('button')];
        expect(explicit?.className).toBe(live?.className);
    });
});
