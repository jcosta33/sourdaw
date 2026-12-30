import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { type CrustMultiBand } from '../../../models/CrustPatch';
import { CrustBandsDisplay } from '../CrustBandsDisplay';

function renderDisplay(multiBand: CrustMultiBand, crossover1 = 80, crossover2 = 2_000) {
    return render(<CrustBandsDisplay multiBand={multiBand} crossover1={crossover1} crossover2={crossover2} />);
}

function crossoverLines(container: HTMLElement): HTMLElement[] {
    return [...container.querySelectorAll<HTMLElement>('[data-slot="crossover-line"]')];
}

describe('Crust bands display', () => {
    it.each<[CrustMultiBand, string]>([
        ['wideband', 'One band from 20 Hz to 20 kHz'],
        ['3band', '3 bands, split at 80 Hz and 2 kHz'],
        ['5band', '5 bands, split at 32 Hz, 80 Hz, 2 kHz and 8 kHz'],
    ])('says what a %s split shows', (multiBand, name) => {
        renderDisplay(multiBand);

        expect(screen.getByRole('img', { name })).toBeInTheDocument();
    });

    it('draws no crossover line when wideband', () => {
        const { container } = renderDisplay('wideband');

        expect(crossoverLines(container)).toEqual([]);
    });

    it('stands each crossover on the logarithmic scale beside its frequency', () => {
        const { container } = renderDisplay('5band');

        const lines = crossoverLines(container);

        expect(lines.map((line) => line.textContent)).toEqual(['32 Hz', '80 Hz', '2 kHz', '8 kHz']);
        // log(f / 20) / log(1000), as a percentage of the width.
        const positions = [6.804, 20.069, 66.667, 86.735];
        for (const [index, line] of lines.entries()) {
            expect(Number.parseFloat(line.style.left)).toBeCloseTo(positions[index] ?? Number.NaN, 2);
        }
    });

    it('prints the scale from 20 Hz to 20 k with a line at each figure', () => {
        const { container } = renderDisplay('wideband');

        // log(f / 20) / log(1000), as a percentage of the width, so 200 Hz stands a third of the way along.
        const marks = [
            ['20 Hz', 0],
            ['50', 13.265],
            ['100', 23.299],
            ['200', 33.333],
            ['500', 46.598],
            ['1 k', 56.632],
            ['2 k', 66.667],
            ['5 k', 79.931],
            ['10 k', 89.966],
            ['20 k', 100],
        ] as const;

        const lines = Array.from(container.querySelectorAll<HTMLElement>('[data-slot="scale-line"]'));

        expect(lines).toHaveLength(marks.length);
        for (const [index, [figure, percent]] of marks.entries()) {
            const figureLeft = screen.getByText(figure).style.left;
            expect(Number.parseFloat(figureLeft), figure).toBeCloseTo(percent, 2);
            expect(lines[index]?.style.left, figure).toBe(figureLeft);
        }
    });

    it('draws one line where two splits fall on one frequency', () => {
        const { container } = renderDisplay('5band', 20);

        expect(crossoverLines(container).map((line) => line.textContent)).toEqual(['20 Hz', '2 kHz', '8 kHz']);
    });
});
