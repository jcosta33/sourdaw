/**
 * The drawn sizes of keys, and what a key that is one of several looks like.
 */

import { type ReactElement } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Button } from '../../ui/button';
import { DawPluginChip } from '../DawPluginChip';
import { LatchButton } from '../LatchButton';

const sizes: [string, () => ReactElement, string[]][] = [
    ['Button sm', () => <Button size="sm">Key</Button>, ['h-[26px]', 'px-[9px]']],
    ['Button icon-sm', () => <Button size="icon-sm">Key</Button>, ['size-[26px]', 'p-0']],
    ['Button icon-wide', () => <Button size="icon-wide">Key</Button>, ['h-[26px]', 'w-[34px]', 'rounded-sm', 'p-0']],
    // 28px high with 14px at each side.
    ['Button default', () => <Button>Key</Button>, ['h-7', 'px-3.5']],
    ['destructive Button default', () => <Button variant="destructive">Key</Button>, ['h-7', 'px-3.5']],
    ['row Button default', () => <Button variant="row">Key</Button>, ['min-h-7', 'px-3.5']],
    ['link Button default', () => <Button variant="link">Key</Button>, ['h-7', 'px-3.5']],
    ['primary Button default', () => <Button variant="primary">Key</Button>, ['h-7', 'px-3.5']],
    ['ghost Button default', () => <Button variant="ghost">Key</Button>, ['h-7', 'px-3.5']],
    ['Button icon', () => <Button size="icon">Key</Button>, ['size-8']],
    ['Button xs', () => <Button size="xs">Key</Button>, ['h-5', 'px-[7px]']],
    [
        'Button panel',
        () => <Button size="panel">Key</Button>,
        ['h-7', 'min-w-7', 'px-[11px]', 'gap-[7px]', 'daw-lamp', 'leading-[1.3]'],
    ],
    [
        'ghost Button panel',
        () => (
            <Button variant="ghost" size="panel">
                Key
            </Button>
        ),
        ['h-7', 'px-[11px]', 'daw-lamp', 'leading-[1.3]'],
    ],
    [
        'Button icon-panel',
        () => <Button size="icon-panel">Key</Button>,
        ['size-7', 'p-0', 'aria-pressed:daw-lamp-line'],
    ],
    [
        'segment Button panel-segment',
        () => (
            <Button variant="segment" size="panel-segment">
                Key
            </Button>
        ),
        ['h-6', 'px-2.5', 'text-xs', 'font-[450]', 'leading-[1.3]'],
    ],
    // Brass and ghost draw no border, so they take the pixel like a flat key.
    [
        'primary Button sm',
        () => (
            <Button variant="primary" size="sm">
                Key
            </Button>
        ),
        ['h-[26px]', 'px-[9px]'],
    ],
    [
        'ghost Button sm',
        () => (
            <Button variant="ghost" size="sm">
                Key
            </Button>
        ),
        ['h-[26px]', 'px-[9px]'],
    ],
    ['LatchButton sm', () => <LatchButton size="sm">Key</LatchButton>, ['h-[26px]', 'px-[7px]']],
    ['LatchButton md', () => <LatchButton size="md">Key</LatchButton>, ['h-8', 'px-[13px]']],
    [
        'primary LatchButton sm',
        () => (
            <LatchButton variant="primary" size="sm">
                Key
            </LatchButton>
        ),
        ['h-[26px]', 'px-[7px]'],
    ],
    // Drawn 18px high, with the 20px it was still there to hit.
    [
        'LatchButton icon-sm',
        () => <LatchButton size="icon-sm">Key</LatchButton>,
        [
            'w-5',
            'h-[18px]',
            'overflow-visible',
            'after:absolute',
            'after:inset-x-0',
            'after:-inset-y-px',
            "after:content-['']",
        ],
    ],
    ['transport latch', () => <LatchButton size="transport">Key</LatchButton>, ['size-9']],
    ['transport Play latch', () => <LatchButton size="transport-play">Key</LatchButton>, ['h-9', 'w-14']],
    ['transport toggle latch', () => <LatchButton size="transport-toggle">Key</LatchButton>, ['h-9', 'w-8']],
    ['chip xs', () => <DawPluginChip>Key</DawPluginChip>, ['px-[9px]', 'py-[3px]']],
    ['chip sm', () => <DawPluginChip size="sm">Key</DawPluginChip>, ['px-[13px]', 'py-[5px]']],
];

describe('key sizes', () => {
    it.each(sizes)('draws %s at its size', (_name, control, classes) => {
        render(control());

        expect(screen.getByRole('button')).toHaveClass(...classes);
    });
});

describe('a key that is one of several', () => {
    it.each(['default', 'ghost'] as const)(
        'draws a %s radio Button without a lamp, in the choice colours',
        (variant) => {
            render(
                <Button variant={variant} role="radio" aria-checked>
                    Draw
                </Button>
            );

            // `daw-lamp` draws nothing on a radio: flatKeys.spec holds its selectors to that.
            expect(screen.getByRole('radio')).toHaveClass(
                '[&[role=radio]]:text-choice-idle',
                '[&[role=radio][aria-checked=true]]:text-choice'
            );
            expect(screen.getByRole('radio')).not.toHaveAttribute('aria-pressed');
        }
    );

    it('lies a chosen radio chip flat on the choice fill, with its foot and no lamp', () => {
        render(
            <DawPluginChip role="radio" aria-checked active tone="amber">
                Keys
            </DawPluginChip>
        );
        const chip = screen.getByRole('radio');

        expect(chip).toHaveClass('bg-choice-fill', 'daw-forced-on', 'text-choice');
        expect(chip).not.toHaveClass('daw-key-on');
        expect(chip).not.toHaveClass('daw-key');
        expect(chip).not.toHaveAttribute('aria-pressed');
        expect(chip.className).not.toContain('--key-light');
    });

    it('draws the other radio chips as a bare label, lit with the half fill when the pointer is over one', () => {
        render(
            <DawPluginChip role="radio" aria-checked={false} active={false} tone="amber">
                Keys
            </DawPluginChip>
        );
        const chip = screen.getByRole('radio');

        expect(chip).toHaveClass('daw-ghost-edge', 'text-choice-idle');
        expect(chip).not.toHaveClass('text-text-secondary');
        expect(chip).not.toHaveClass('daw-key');
        expect(chip).toHaveClass('hover:bg-choice-fill-hover', 'hover:text-text-primary');
    });
});
