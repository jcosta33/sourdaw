import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Button } from '../button';

const VARIANTS = ['default', 'primary', 'ghost', 'destructive', 'ghost-danger', 'link'] as const;
const PAIRS = [
    { small: 'panel-sm', full: 'panel', smallHeight: 'h-6', fullHeight: 'h-7' },
    { small: 'icon-panel-sm', full: 'icon-panel', smallHeight: 'size-6', fullHeight: 'size-7' },
] as const;

function classesOf(element: HTMLElement): string[] {
    return Array.from(element.classList).sort();
}

describe.each(PAIRS)('the $small Button', ({ small, full, smallHeight, fullHeight }) => {
    it.each(VARIANTS)('differs from the %s panel key in its 24px height alone', (variant) => {
        render(
            <>
                <Button variant={variant} size={small}>
                    Small
                </Button>
                <Button variant={variant} size={full}>
                    Full
                </Button>
            </>
        );
        const smallKey = screen.getByRole('button', { name: 'Small' });
        const fullKey = screen.getByRole('button', { name: 'Full' });

        expect(smallKey).toHaveClass(smallHeight);
        expect(classesOf(smallKey)).toEqual(
            classesOf(fullKey)
                .map((name) => (name === fullHeight ? smallHeight : name))
                .sort()
        );
    });
});

describe('the lamp of a small panel key that is on', () => {
    it('is the dot of a key with a label', () => {
        render(
            <Button size="panel-sm" aria-pressed>
                Solo
            </Button>
        );

        expect(screen.getByRole('button', { pressed: true })).toHaveClass('daw-lamp', 'aria-pressed:daw-key-on');
    });

    it('is the line under the icon of a square key', () => {
        render(<Button size="icon-panel-sm" aria-label="Solo" aria-pressed />);
        const key = screen.getByRole('button', { pressed: true });

        expect(key).toHaveClass('aria-pressed:daw-lamp-line', 'aria-pressed:daw-key-on');
        expect(key).not.toHaveClass('daw-lamp');
    });
});
