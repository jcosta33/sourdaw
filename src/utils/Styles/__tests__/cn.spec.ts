import { describe, it, expect } from 'vitest';

import { cn } from '../cn';

describe('cn', () => {
    it('should merge class strings', () => {
        expect(cn('a', 'b')).toBe('a b');
    });

    it('should resolve tailwind conflicts with tailwind-merge', () => {
        expect(cn('p-2', 'p-4')).toBe('p-4');
    });

    it('should ignore falsy inputs', () => {
        expect(cn('base', (false as boolean) && 'x', 'end')).toBe('base end');
    });

    it.each([
        ['text-caption', 'text-lit'],
        ['text-lit', 'text-caption'],
        ['shadow-elevation-raised', 'shadow-black/20'],
        ['shadow-black/20', 'shadow-elevation-raised'],
        ['leading-none', 'text-caption'],
        ['hover:text-caption', 'hover:text-lit'],
    ])('keeps both %s and %s', (first, second) => {
        expect(cn(first, second)).toBe(`${first} ${second}`);
    });

    it.each([
        ['text-caption', 'text-body'],
        ['text-sm', 'text-caption'],
        ['text-caption', 'text-sm'],
        ['text-[11px]', 'text-caption'],
        ['text-caption', 'text-[11px]'],
        ['rounded-micro', 'rounded-round'],
        ['h-track-height', 'h-transport-height'],
        ['animate-pulse-slow', 'animate-shimmer'],
        ['ease-press', 'ease-snap'],
        ['hover:text-sm', 'hover:text-caption'],
    ])('lets the later of %s and %s win', (first, second) => {
        expect(cn(first, second)).toBe(second);
    });
});
