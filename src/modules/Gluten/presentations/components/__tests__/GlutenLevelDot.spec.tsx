import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { glutenMeterStore, updateGlutenMeters } from '../../../stores/glutenStore';
import { type GlutenCurveSettings } from '../../helpers/glutenTransferCurve';
import { GlutenLevelDot } from '../GlutenLevelDot';

const SETTINGS: GlutenCurveSettings = {
    ...DEFAULT_PATCH,
    topology: 'vca',
    threshold: -30,
    ratio: 2,
    knee: 0,
    range: 60,
    makeup: 0,
};

function renderDot() {
    const { container } = render(
        <svg>
            <GlutenLevelDot deviceId="dot" settings={SETTINGS} />
        </svg>
    );
    return () => container.querySelector('[data-slot="curve-level"]');
}

function meter(inputDb: number): void {
    act(() => updateGlutenMeters('dot', { grDb: 0, inputDb, outputDb: inputDb }));
}

describe('GlutenLevelDot', () => {
    beforeEach(() => {
        glutenMeterStore.set({});
    });

    it.each([-100, -60])('draws no dot without a signal (%s dB)', (inputDb) => {
        const dot = renderDot();
        expect(dot()).toBeNull();

        meter(inputDb);

        expect(dot()).toBeNull();
    });

    it('sits on the curve at the measured input level and follows it', () => {
        const dot = renderDot();

        meter(0);
        // At 2:1 over -30 dB, an input of 0 dB comes out at -15 dB.
        expect(dot()).toHaveAttribute('cx', '100%');
        expect(dot()).toHaveAttribute('cy', '25%');

        meter(-45);
        expect(dot()).toHaveAttribute('cx', '25%');
        expect(dot()).toHaveAttribute('cy', '75%');
    });

    // The dot stands outside the scaled drawing, so its radius is in CSS pixels at every size of the screen.
    it('is 5px in radius', () => {
        const dot = renderDot();

        meter(0);

        expect(dot()).toHaveAttribute('r', '5');
    });

    it('takes the highlight colour under forced colours', () => {
        const dot = renderDot();

        meter(0);

        expect(dot()).toHaveClass('forced-colors:fill-[Highlight]');
    });

    it('stays at the edge of the curve for an input above 0 dB', () => {
        const dot = renderDot();

        meter(3);

        expect(dot()).toHaveAttribute('cx', '100%');
        expect(dot()).toHaveAttribute('cy', '25%');
    });
});
