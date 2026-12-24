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

    it('draws its own chevron in a 25px lane 10px from the edge on the default size', () => {
        render(
            <DawCompactSelect aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[25px]');
        expect(select).toHaveClass('[--select-chevron-inset:10px]');
    });

    it('draws the micro chevron in an 18px lane 6px from the edge', () => {
        render(
            <DawCompactSelect aria-label="Shape" size="micro">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[18px]');
        expect(select).toHaveClass('[--select-chevron-inset:6px]');
        expect(select).not.toHaveClass('pr-[25px]');
    });

    it('keeps the lane when a caller pads the select, on either size', () => {
        const { unmount } = render(
            <DawCompactSelect aria-label="Shape" className="px-4 pr-0">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('px-4');
        expect(select).toHaveClass('pr-[25px]');
        expect(select).not.toHaveClass('pr-0');
        unmount();

        render(
            <DawCompactSelect aria-label="Shape" size="micro" className="px-0.5 pr-2">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const micro = screen.getByRole('combobox', { name: 'Shape' });

        expect(micro).toHaveClass('px-0.5');
        expect(micro).toHaveClass('pr-[18px]');
        expect(micro).not.toHaveClass('pr-2');
    });
});
