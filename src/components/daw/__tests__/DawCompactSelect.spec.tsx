import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { DawCompactSelect } from '../DawCompactSelect';

describe('DawCompactSelect', () => {
    it('should render options', () => {
        render(
            <DawCompactSelect tone="inset" aria-label="Shape">
                <option value="a">A</option>
                <option value="b">B</option>
            </DawCompactSelect>
        );
        expect(screen.getByRole('combobox', { name: 'Shape' })).toHaveClass('daw-recess');
    });

    it('draws the dialog size 28px high with 9px before its label', () => {
        render(
            <DawCompactSelect size="md" aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('h-7', 'pl-[9px]', 'rounded-sm', 'text-xs');
        expect(select).not.toHaveClass('h-6');
    });
});
