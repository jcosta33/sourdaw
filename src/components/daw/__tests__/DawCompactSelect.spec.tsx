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

    it('draws its own chevron and reserves a 24px lane for it', () => {
        render(
            <DawCompactSelect aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-6');
    });

    it('keeps the 24px lane when a caller pads the select', () => {
        render(
            <DawCompactSelect aria-label="Shape" className="px-4 pr-0">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('px-4');
        expect(select).toHaveClass('pr-6');
        expect(select).not.toHaveClass('pr-0');
    });
});
