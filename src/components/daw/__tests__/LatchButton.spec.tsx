import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { primaryUse } from '#/styles/testing/primaryUse';

import { LatchButton } from '../LatchButton';

describe('LatchButton — active state', () => {
    it('reflects active=true on data-active', () => {
        render(<LatchButton active>Solo</LatchButton>);
        expect(screen.getByRole('button', { name: 'Solo' })).toHaveAttribute('data-active', 'true');
    });

    it('reflects active=false on data-active', () => {
        render(<LatchButton active={false}>Mute</LatchButton>);
        expect(screen.getByRole('button', { name: 'Mute' })).toHaveAttribute('data-active', 'false');
    });

    it('defaults to inactive when active is omitted', () => {
        render(<LatchButton>Rec</LatchButton>);
        expect(screen.getByRole('button', { name: 'Rec' })).toHaveAttribute('data-active', 'false');
    });
});

describe('LatchButton — active vs inactive styling', () => {
    it('is a lit key when active, and does not move', () => {
        render(<LatchButton active>Test</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Test' });
        expect(btn).toHaveClass('daw-key-on');
        expect(btn).not.toHaveClass('daw-key');
        expect(btn).not.toHaveClass('hover:daw-key-hover');
        expect(btn.getAttribute('style')).toBeNull();
        expect(btn.className).not.toContain('translate');
    });

    it('is a key at rest with a hover when inactive', () => {
        render(<LatchButton active={false}>Test</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Test' });
        expect(btn).toHaveClass('daw-key', 'hover:daw-key-hover');
        expect(btn).not.toHaveClass('daw-key-on');
    });

    it.each(['lit', 'solo', 'mute', 'record', 'play'] as const)(
        'presses a %s latch that is off into the recess while held, and brightens its label',
        (variant) => {
            render(<LatchButton variant={variant}>Test</LatchButton>);
            const btn = screen.getByRole('button', { name: 'Test' });

            expect(btn).toHaveClass('active:daw-key-on', 'group/latch');
            expect(btn.querySelector('span')).toHaveClass(
                'group-hover/latch:text-text-primary',
                'group-active/latch:text-text-primary'
            );
        }
    );

    it('lights a lit latch with the shared lamp and the bright label', () => {
        render(<LatchButton active>Test</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Test' });

        expect(btn).toHaveClass('daw-lamp');
        // A light of its own would replace the shared lamp.
        expect(btn.className).not.toMatch(/\[--(?:lamp|key-light):/u);
        expect(btn.querySelector('span')).toHaveClass('text-text-primary');
    });

    it.each([false, true])('rings the latch under keyboard focus (active=%s)', (active) => {
        render(<LatchButton active={active}>Test</LatchButton>);

        expect(screen.getByRole('button', { name: 'Test' })).toHaveClass(
            'focus-visible:ring-1',
            'focus-visible:ring-ring'
        );
    });
});

describe('LatchButton — meaning of the light', () => {
    it.each(['record', 'play'] as const)('draws an active %s latch with a line in its colour', (variant) => {
        render(
            <LatchButton active variant={variant}>
                Key
            </LatchButton>
        );
        const btn = screen.getByRole('button', { name: 'Key' });
        expect(btn).toHaveClass(
            'daw-lamp-line',
            `[--lamp:var(--color-lamp-${variant})]`,
            `[--key-light:var(--color-state-${variant})]`
        );
        expect(btn.querySelector('span')).toHaveClass('text-key-label');
    });

    it.each(['solo', 'mute'] as const)('draws an active %s latch with a coloured letter and line', (variant) => {
        render(
            <LatchButton active variant={variant} size="icon-sm">
                Key
            </LatchButton>
        );
        const btn = screen.getByRole('button', { name: 'Key' });
        expect(btn).toHaveClass('daw-lamp-line', `[--lamp:var(--color-lamp-${variant})]`);
        expect(btn.querySelector('span')).toHaveClass(`text-letter-${variant}`);
    });

    it.each([
        ['xs', 'daw-lamp'],
        ['sm', 'daw-lamp'],
        ['md', 'daw-lamp'],
        ['lg', 'daw-lamp'],
        ['transport', 'daw-lamp-over'],
        ['transport-toggle', 'daw-lamp-over'],
    ] as const)('gives a %s lit latch its lamp whether it is on or off', (size, lamp) => {
        const { rerender } = render(<LatchButton size={size}>Key</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Key' });
        expect(btn).toHaveClass(lamp);

        rerender(
            <LatchButton size={size} active>
                Key
            </LatchButton>
        );
        expect(btn).toHaveClass(lamp);
        expect(btn.querySelector('span')).toHaveClass('text-text-primary');
    });

    // PRE and POST in a send announce no pressed state, and the line is still their mark.
    it.each(['icon', 'icon-sm'] as const)('gives a %s lit latch the line while it is on', (size) => {
        const { rerender } = render(<LatchButton size={size}>Key</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Key' });
        expect(btn).not.toHaveAttribute('aria-pressed');
        expect(btn.className).not.toContain('daw-lamp');

        rerender(
            <LatchButton size={size} active>
                Key
            </LatchButton>
        );
        expect(btn).toHaveClass('daw-lamp-line');
        expect(btn.querySelector('span')).toHaveClass('text-text-primary');
    });

    it.each(['transport', 'transport-toggle', 'icon'] as const)(
        'gives the %s record key no lamp: its circle says it',
        (size) => {
            render(
                <LatchButton active variant="record" size={size}>
                    Key
                </LatchButton>
            );

            expect(screen.getByRole('button', { name: 'Key' }).className).not.toContain('daw-lamp');
        }
    );

    it.each(['solo', 'mute', 'record'] as const)('keeps an inactive %s latch muted and unlit', (variant) => {
        render(
            <LatchButton active={false} variant={variant}>
                Key
            </LatchButton>
        );
        const btn = screen.getByRole('button', { name: 'Key' });
        expect(btn.className).not.toContain('--key-light');
        expect(btn.className).not.toContain('daw-lamp');
        expect(btn.querySelector('span')).toHaveClass('text-text-secondary');
        expect(btn.querySelector('span')!.className).not.toMatch(/state-|letter-/u);
    });

    it('is brass at rest and pressed brass when active for the primary latch', () => {
        const { rerender } = render(<LatchButton variant="primary">Play</LatchButton>);
        const btn = screen.getByRole('button', { name: 'Play' });
        expect(btn).toHaveClass('daw-brass', 'data-[active=true]:daw-brass-pressed');
        expect(btn).toHaveAttribute('data-active', 'false');

        rerender(
            <LatchButton variant="primary" active>
                Play
            </LatchButton>
        );
        expect(btn).toHaveAttribute('data-active', 'true');
        expect(btn).not.toHaveClass('daw-key');
        expect(btn).not.toHaveClass('daw-key-on');
    });

    // primaryColourUse.spec allows this file as a whole, so the other variants are held to it here.
    it.each(
        (['lit', 'solo', 'mute', 'record', 'play'] as const).flatMap((variant) =>
            [false, true].map((active) => ({ variant, active }))
        )
    )('keeps primary and brass off the $variant latch (active=$active)', ({ variant, active }) => {
        render(
            <LatchButton variant={variant} active={active}>
                Key
            </LatchButton>
        );
        const btn = screen.getByRole('button', { name: 'Key' });
        const classes = [btn, ...btn.querySelectorAll('*')].flatMap((element) => [...element.classList]);

        expect(classes.filter((className) => primaryUse.test(className))).toEqual([]);
    });

    it('lightens the brass under the pointer, except where it is disabled', () => {
        render(
            <LatchButton variant="primary" disabled>
                Play
            </LatchButton>
        );
        // A disabled latch takes no pointer events, so its hover rule cannot match.
        expect(screen.getByRole('button', { name: 'Play' })).toHaveClass(
            'hover:daw-brass-hover',
            'disabled:pointer-events-none'
        );
    });
});

describe('LatchButton — disabled state', () => {
    it('gives a disabled latch the unavailable colour on its icon, label and lamp, never a faded opacity', () => {
        render(
            <LatchButton active disabled>
                Loop
            </LatchButton>
        );
        const button = screen.getByRole('button', { name: 'Loop' });
        const label = button.querySelector('span');

        expect(button).toHaveClass('disabled:text-label-unavailable', 'disabled:unavailable-lamp');
        expect(label).toHaveClass('group-disabled/latch:text-label-unavailable');
        expect(button).toHaveClass(
            'forced-colors:disabled:text-[GrayText]',
            'forced-colors:disabled:[&_*]:text-[GrayText]'
        );
        expect(label).toHaveClass('forced-colors:group-disabled/latch:text-[GrayText]');
        expect(button.className).not.toMatch(/disabled:opacity-(?!100)/u);
    });
});

describe('LatchButton — sizes', () => {
    it('applies the md size class by default', () => {
        render(<LatchButton>Test</LatchButton>);
        expect(screen.getByRole('button', { name: 'Test' }).className).toContain('h-8');
    });

    it('applies the sm size class when size="sm"', () => {
        render(<LatchButton size="sm">Test</LatchButton>);
        expect(screen.getByRole('button', { name: 'Test' }).className).toContain('h-[26px]');
    });

    it('applies the icon size class when size="icon"', () => {
        render(<LatchButton size="icon">X</LatchButton>);
        expect(screen.getByRole('button', { name: 'X' }).className).toContain('size-6');
    });
});

describe('LatchButton — interaction', () => {
    it('invokes onClick', () => {
        const onClick = vi.fn();
        render(
            <LatchButton active={false} onClick={onClick}>
                Tap
            </LatchButton>
        );
        fireEvent.click(screen.getByRole('button'));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
