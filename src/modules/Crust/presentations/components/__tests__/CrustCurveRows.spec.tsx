import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { CrustCurveRows } from '../CrustCurveRows';

const ROWS = [
    { value: 'slow', label: 'Slow', gainsDb: [0, -6, -3] },
    { value: 'fast', label: 'Fast', gainsDb: [0, -6, 0] },
] as const;

function renderRows(chosen: 'slow' | 'fast' = 'slow', rowHeight: 'list' | 'tall' = 'tall') {
    const onChoose = vi.fn<(value: 'slow' | 'fast') => void>();
    render(
        <CrustCurveRows name="Characters" rows={ROWS} chosen={chosen} rowHeight={rowHeight} onChoose={onChoose} />
    );
    const group = within(screen.getByRole('group', { name: 'Characters' }));

    return { onChoose, row: (name: string) => group.getByRole('button', { name }) };
}

function drawing(row: HTMLElement, slot: 'curve-area' | 'curve-line'): Element {
    const path = row.querySelector(`[data-slot="${slot}"]`);
    if (path === null) {
        throw new Error(`The row draws no ${slot}`);
    }
    return path;
}

describe('Crust curve rows', () => {
    it('names each row by its name alone', () => {
        const { row } = renderRows();

        expect(row('Slow')).toHaveAccessibleName('Slow');
        expect(row('Fast')).toHaveAccessibleName('Fast');
    });

    it.each([
        ['list', 'h-7', '22'],
        ['tall', 'h-[47px]', '33'],
    ] as const)('fits the curve into a %s row and keeps its stroke true', (rowHeight, heightClass, curveHeight) => {
        const { row } = renderRows('slow', rowHeight);

        const svg = row('Slow').querySelector('svg');

        expect(row('Slow')).toHaveClass(heightClass);
        expect(svg).toHaveAttribute('height', curveHeight);
        expect(svg).toHaveAttribute('viewBox', '0 0 112 33');
        expect(svg).toHaveAttribute('preserveAspectRatio', 'none');
        expect(drawing(row('Slow'), 'curve-line')).toHaveAttribute('vector-effect', 'non-scaling-stroke');
    });

    it('marks only the chosen row as pressed and reports the row clicked', () => {
        const { row, onChoose } = renderRows('fast');

        expect(row('Fast')).toHaveAttribute('aria-pressed', 'true');
        expect(row('Slow')).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(row('Slow'));

        expect(onChoose).toHaveBeenCalledExactlyOnceWith('slow');
    });

    it('draws the gains as a filled area under unity and a line over the same points', () => {
        const { row } = renderRows();

        expect(drawing(row('Slow'), 'curve-area')).toHaveAttribute('d', 'M0 4 L0 4 L56 29.2 L112 16.6 L112 4 Z');
        expect(drawing(row('Slow'), 'curve-line')).toHaveAttribute('d', 'M0 4 L56 29.2 L112 16.6');
        expect(row('Slow').querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    });

    it('colours only the chosen curve as reduction and leaves the drawing to the text colour when forced', () => {
        const { row } = renderRows('slow');

        expect(drawing(row('Slow'), 'curve-line')).toHaveClass('stroke-screen-reduction');
        expect(drawing(row('Slow'), 'curve-area')).toHaveClass('fill-screen-reduction');
        expect(drawing(row('Fast'), 'curve-line')).toHaveClass('stroke-choice-idle');
        expect(drawing(row('Fast'), 'curve-area')).toHaveClass('fill-text-primary');
        for (const name of ['Slow', 'Fast']) {
            expect(drawing(row(name), 'curve-area')).toHaveClass('forced-colors:fill-none');
            expect(drawing(row(name), 'curve-line')).toHaveClass('forced-colors:stroke-[currentColor]');
        }
    });
});
