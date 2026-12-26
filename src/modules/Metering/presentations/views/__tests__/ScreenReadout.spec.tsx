import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { ScreenReadout } from '../ScreenReadout';

describe('ScreenReadout', () => {
    it('puts the label first and the value after it on one line', () => {
        render(<ScreenReadout label="I" value="-14.0 LUFS" />);
        const row = screen.getByText('I').parentElement;
        expect(row?.firstElementChild).toHaveTextContent('I');
        expect(row?.lastElementChild).toHaveTextContent('-14.0 LUFS');
    });

    it('draws label and value in the screen label colour at the shared caption size', () => {
        render(<ScreenReadout label="I" value="-14.0 LUFS" />);
        for (const text of ['I', '-14.0 LUFS']) {
            const part = screen.getByText(text);
            expect(part).toHaveClass('text-caption', 'text-[var(--color-screen-label)]');
        }
    });

    it('sets the value in the mono face', () => {
        render(<ScreenReadout label="I" value="-14.0 LUFS" />);
        expect(screen.getByText('-14.0 LUFS')).toHaveClass('font-mono');
    });

    it('centres the value alone when no label is given', () => {
        render(<ScreenReadout value="-14.0 LUFS" />);
        const value = screen.getByText('-14.0 LUFS');
        const row = value.parentElement;
        expect(row).toHaveClass('justify-center');
        expect(row?.childElementCount).toBe(1);
        expect(value).toHaveClass('text-caption', 'text-[var(--color-screen-label)]', 'font-mono');
    });

    it('wraps the label onto its own line when the row has no room for both', () => {
        render(<ScreenReadout label="Integrated" value="-16.1 LUFS" />);
        const row = screen.getByText('Integrated').parentElement;
        expect(row).toHaveClass('flex-wrap');
    });

    it('keeps the value on one unbroken line', () => {
        render(<ScreenReadout label="Integrated" value="-16.1 LUFS" />);
        expect(screen.getByText('-16.1 LUFS')).toHaveClass('whitespace-nowrap');
    });

    it('keeps an inner margin so the text clears the frame edges', () => {
        render(<ScreenReadout label="I" value="-14.0 LUFS" />);
        const row = screen.getByText('I').parentElement;
        expect(row).toHaveClass('px-1', 'pb-0.5');
    });
});
