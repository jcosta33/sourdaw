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

    it('keeps a disabled select value at secondary text colour, not opacity', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });
        expect(select).toHaveClass('disabled:text-text-secondary');
        expect(select.className).not.toMatch(/opacity-/u);
    });

    it('draws the dialog size 28px high with 9px before its label and the chevron lane after it', () => {
        render(
            <DawCompactSelect size="md" aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('h-7', 'px-[9px]', 'rounded-sm', 'text-xs');
        expect(select).not.toHaveClass('h-6');
        expect(select).toHaveClass('daw-select-chevron', 'pr-[24px]', '[--select-chevron-inset:10px]');
    });

    it('draws its own chevron in a 24px lane 10px from the edge on the default size', () => {
        render(
            <DawCompactSelect aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[24px]');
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
        expect(select).not.toHaveClass('pr-[24px]');
    });

    it('keeps the lane when a caller pads the select, on either size', () => {
        const { unmount } = render(
            <DawCompactSelect aria-label="Shape" className="px-4 pr-0">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('px-4');
        expect(select).toHaveClass('pr-[24px]');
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
