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
    // 28px high with 14px at each side: ghost, the one variant with a border of its own, has 13px inside it.
    ['Button default', () => <Button>Key</Button>, ['h-7', 'px-3.5']],
    ['outline Button default', () => <Button variant="outline">Key</Button>, ['h-7', 'px-3.5']],
    ['link Button default', () => <Button variant="link">Key</Button>, ['h-7', 'px-3.5']],
    ['primary Button default', () => <Button variant="primary">Key</Button>, ['h-7', 'px-3.5']],
    ['ghost Button default', () => <Button variant="ghost">Key</Button>, ['h-7', 'px-[13px]']],
    ['Button xs', () => <Button size="xs">Key</Button>, ['h-5', 'px-[7px]']],
    ['Button lg', () => <Button size="lg">Key</Button>, ['h-10', 'px-[25px]']],
    // Brass draws no border, so it takes the pixel like a flat key; ghost keeps one of its own.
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
        ['h-[26px]', 'px-2'],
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
    it.each(['secondary', 'ghost'] as const)(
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

    it('draws a chosen radio chip pressed in, without a lamp', () => {
        render(
            <DawPluginChip role="radio" aria-checked active tone="amber">
                Keys
            </DawPluginChip>
        );
        const chip = screen.getByRole('radio');

        expect(chip).toHaveClass('daw-key-on', 'text-choice');
        expect(chip).not.toHaveAttribute('aria-pressed');
        expect(chip.className).not.toContain('--key-light');
    });

    it('draws the other radio chips in the quiet choice colour until the pointer is over one', () => {
        render(
            <DawPluginChip role="radio" aria-checked={false} active={false} tone="amber">
                Keys
            </DawPluginChip>
        );
        const chip = screen.getByRole('radio');

        expect(chip).toHaveClass('daw-key', 'text-choice-idle');
        expect(chip).not.toHaveClass('text-text-secondary');
        expect(chip).toHaveClass('hover:text-text-primary');
    });
});
