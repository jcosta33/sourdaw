import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { type CrustSaturationSettings } from '../../helpers/crustSaturationCurve';
import { CrustSaturationCurve } from '../CrustSaturationCurve';

const ON: CrustSaturationSettings = { satEnabled: true, satAlgorithm: 'tape', satDrive: 0, satMix: 100 };

function renderCurve(settings: Partial<CrustSaturationSettings> = {}) {
    render(<CrustSaturationCurve {...ON} {...settings} />);
    const screenBox = screen.getByRole('img');
    const line = screenBox.querySelector('[data-slot="curve-line"]');
    if (line === null) {
        throw new Error('The screen draws no curve');
    }
    const points = (line.getAttribute('d') ?? '')
        .slice(1)
        .split(' L')
        .map((point) => point.split(' ').map(Number));

    return { screenBox, line, points };
}

describe('Crust saturation curve', () => {
    it.each([
        [{}, 'Saturation curve: Tape, shaping the signal'],
        [{ satEnabled: false }, 'Saturation curve: Tape, leaving the signal unchanged'],
        [{ satMix: 0, satAlgorithm: 'fold' }, 'Saturation curve: Fold, leaving the signal unchanged'],
    ] as const)('says its type and whether it is acting for %j', (settings, name) => {
        const { screenBox } = renderCurve(settings);

        expect(screenBox).toHaveAccessibleName(name);
    });

    // Full scale stands 58 units from the centre at 72, level out upwards. Tape halves full scale.
    it('plots the level out against the level in', () => {
        const { points } = renderCurve();

        expect(points[0]).toEqual([14, 101]);
        expect(points[58]).toEqual([72, 72]);
        expect(points.at(-1)).toEqual([130, 43]);
    });

    it('lies on the line for no change, in the idle colour, while it is not acting', () => {
        const { line, points } = renderCurve({ satEnabled: false });

        expect(points[0]).toEqual([14, 130]);
        expect(points.at(-1)).toEqual([130, 14]);
        expect(line).toHaveClass('stroke-choice-idle');
        expect(line).not.toHaveClass('stroke-(--color-part-coral)');
    });

    it("takes the saturation's colour while it is acting and the text colour when colours are forced", () => {
        const { line } = renderCurve();

        expect(line).toHaveClass('stroke-(--color-part-coral)');
        expect(line).toHaveClass('forced-colors:stroke-[currentColor]');
    });
});
