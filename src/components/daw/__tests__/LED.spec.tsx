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
});
