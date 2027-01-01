import { render } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { LED } from '../LED';

describe('LED', () => {
    it('should render with aria-hidden', () => {
        const { container } = render(<LED on variant="cyan" />);
        expect(container.firstChild).toHaveAttribute('aria-hidden', 'true');
    });

    it.each([
        { variant: 'amber', lamp: '[--lamp:var(--color-lamp)]' },
        { variant: 'red', lamp: '[--lamp:var(--color-lamp-record)]' },
        { variant: 'mint', lamp: '[--lamp:var(--color-lamp-play)]' },
        { variant: 'cyan', lamp: '[--key-light:var(--color-accent-cyan)]' },
    ] as const)('lights a $variant LED with its lamp, and only while on', ({ variant, lamp }) => {
        const lit = render(<LED on variant={variant} />).container.firstChild;
        const dark = render(<LED on={false} variant={variant} />).container.firstChild;

        expect(lit).toHaveClass('daw-led', lamp);
        expect(dark).not.toHaveClass('daw-led');
        expect(dark).not.toHaveClass(lamp);
    });

    it('relights the cyan accent for the theme', () => {
        const { container } = render(<LED on variant="cyan" />);
        expect(container.firstChild).toHaveClass('daw-lamp-tone');
    });

    it('should apply size class', () => {
        const { container } = render(<LED on={false} size="lg" />);
        expect(container.firstChild).toHaveClass('size-3');
    });

    it('draws the lit row lamp as 4px of colour with no border', () => {
        const lamp = render(<LED on variant="mint" size="xs" />).container.firstChild;

        expect(lamp).toHaveClass('size-1', 'rounded-full', 'daw-led', '[--lamp:var(--color-lamp-play)]');
        expect(lamp).not.toHaveClass('border');
        expect(lamp).not.toHaveClass('border-shadow-edge');
    });

    it.each([
        { variant: 'amber', tint: 'bg-[var(--color-led-off-amber)]' },
        { variant: 'red', tint: 'bg-[var(--color-led-off-red)]' },
        { variant: 'mint', tint: 'bg-[var(--color-led-off-green)]' },
        { variant: 'cyan', tint: 'bg-[var(--color-led-off-cyan)]' },
    ] as const)('leaves an unlit $variant row lamp plain, a ring in forced colours', ({ variant, tint }) => {
        const lamp = render(<LED on={false} variant={variant} size="xs" />).container.firstChild;

        expect(lamp).toHaveClass(
            'size-1',
            'bg-[var(--color-lamp-off)]',
            'forced-colors:border',
            'forced-colors:border-[CanvasText]'
        );
        expect(lamp).not.toHaveClass('border');
        expect(lamp).not.toHaveClass('border-shadow-edge');
        expect(lamp).not.toHaveClass('shadow-[inset_0_1px_2px_var(--color-recess-cut)]');
        expect(lamp).not.toHaveClass(tint);
        expect(lamp).not.toHaveClass('daw-led');
    });

    it.each([
        { size: 'sm', box: 'size-1.5' },
        { size: 'md', box: 'size-2' },
        { size: 'lg', box: 'size-3' },
    ] as const)('keeps the edge and the tinted recess on the $size lamp', ({ size, box }) => {
        const lit = render(<LED on size={size} />).container.firstChild;
        const dark = render(<LED on={false} size={size} />).container.firstChild;

        expect(lit).toHaveClass(box, 'border', 'border-shadow-edge');
        expect(dark).toHaveClass(
            box,
            'border',
            'border-shadow-edge',
            'shadow-[inset_0_1px_2px_var(--color-recess-cut)]',
            'bg-[var(--color-led-off-amber)]'
        );
        expect(dark).not.toHaveClass('bg-[var(--color-lamp-off)]');
    });
});
