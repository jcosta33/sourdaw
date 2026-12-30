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

        const figures = ['20 Hz', '50', '100', '200', '500', '1 k', '2 k', '5 k', '10 k', '20 k'];

        for (const figure of figures) {
            expect(screen.getByText(figure), figure).toBeInTheDocument();
        }
        expect(container.querySelectorAll('[data-slot="scale-line"]')).toHaveLength(figures.length);
    });

    it('draws one line where two splits fall on one frequency', () => {
        const { container } = renderDisplay('5band', 20);

        expect(crossoverLines(container).map((line) => line.textContent)).toEqual(['20 Hz', '2 kHz', '8 kHz']);
    });
});
