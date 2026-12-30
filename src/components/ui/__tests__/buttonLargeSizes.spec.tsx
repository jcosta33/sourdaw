import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Button } from '../button';

const FLAT_PADDING_AND_LABEL = { lg: ['px-4', 'text-[13px]'], xl: ['px-[18px]', 'text-sm'] } as const;

const KEYS = [
    { size: 'lg', variant: 'default', height: 'h-9', label: FLAT_PADDING_AND_LABEL.lg },
    { size: 'lg', variant: 'primary', height: 'h-9', label: ['px-[18px]', 'text-sm'] },
    { size: 'lg', variant: 'ghost', height: 'h-9', label: FLAT_PADDING_AND_LABEL.lg },
    { size: 'lg', variant: 'destructive', height: 'h-9', label: FLAT_PADDING_AND_LABEL.lg },
    { size: 'lg', variant: 'ghost-danger', height: 'h-9', label: FLAT_PADDING_AND_LABEL.lg },
    { size: 'lg', variant: 'link', height: 'h-9', label: FLAT_PADDING_AND_LABEL.lg },
    { size: 'xl', variant: 'default', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
    { size: 'xl', variant: 'primary', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
    { size: 'xl', variant: 'ghost', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
    { size: 'xl', variant: 'destructive', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
    { size: 'xl', variant: 'ghost-danger', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
    { size: 'xl', variant: 'link', height: 'h-10', label: FLAT_PADDING_AND_LABEL.xl },
] as const;

function classesOf(element: HTMLElement): string[] {
    return Array.from(element.classList).toSorted();
}

describe.each(KEYS)('the $size $variant Button', ({ size, variant, height, label }) => {
    it('differs from the default key in its height, padding and label size alone', () => {
        render(
            <>
                <Button variant={variant} size={size}>
                    Large
                </Button>
                <Button variant={variant}>Default</Button>
            </>
        );
        const largeKey = screen.getByRole('button', { name: 'Large' });
        const defaultKey = screen.getByRole('button', { name: 'Default' });
        const [padding, labelSize] = label;
        const replacements = new Map<string, string>([
            ['h-7', height],
            ['px-3.5', padding],
            ['text-xs', labelSize],
        ]);

        expect(largeKey).toHaveClass(height, padding, labelSize);
        expect(classesOf(largeKey)).toEqual(
            classesOf(defaultKey)
                .map((name) => replacements.get(name) ?? name)
                .toSorted()
        );
    });
});

describe.each([
    { size: 'lg', floor: 'min-h-9' },
    { size: 'xl', floor: 'min-h-10' },
] as const)('the $size row Button', ({ size, floor }) => {
    it('has a minimum height in place of a fixed one', () => {
        render(
            <Button variant="row" size={size}>
                Line
            </Button>
        );
        const row = screen.getByRole('button', { name: 'Line' });

        expect(row).toHaveClass('h-auto', floor);
        expect(row).not.toHaveClass('h-9');
        expect(row).not.toHaveClass('h-10');
    });
});

describe.each(['lg', 'xl'] as const)('the lamp of an %s key that is on', (size) => {
    it.each(['default', 'ghost', 'destructive'] as const)('is the dot of a %s key', (variant) => {
        render(
            <Button variant={variant} size={size} aria-pressed>
                Solo
            </Button>
        );

        expect(screen.getByRole('button', { pressed: true })).toHaveClass('daw-lamp');
    });
});
