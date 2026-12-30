import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ClipToolRow } from '../ClipToolRow';

describe('ClipToolRow', () => {
    it('is a named toolbar with the slot first and the editor controls after it, in order', () => {
        render(
            <ClipToolRow slot={<button type="button">slot</button>}>
                <button type="button">first</button>
                <button type="button">second</button>
            </ClipToolRow>
        );

        const row = screen.getByRole('toolbar', { name: 'Clip editor tools' });
        expect(Array.from(row.children).map((child) => child.textContent)).toEqual(['slot', 'first', 'second']);
    });

    it('is 38px high and neither wraps nor scrolls', () => {
        render(<ClipToolRow slot={<button type="button">slot</button>} />);

        const row = screen.getByRole('toolbar', { name: 'Clip editor tools' });
        expect(row).toHaveClass('h-[38px]', 'shrink-0', 'px-1.5', 'gap-3', 'whitespace-nowrap');
        expect(row).not.toHaveClass('flex-wrap');
        expect(row).not.toHaveClass('overflow-x-auto');
        expect(row).not.toHaveClass('daw-control-strip');
    });
});
