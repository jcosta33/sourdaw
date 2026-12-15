import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { EQCurve } from '../EQCurve';

describe('EQCurve', () => {
    it('should render canvas', () => {
        const { container } = render(
            <EQCurve
                lowGain={0}
                lowFreq={120}
                lowQ={0.7}
                midGain={0}
                midFreq={1000}
                midQ={1}
                highGain={0}
                highFreq={8000}
                highQ={0.7}
            />
        );
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it.each([
        { band: 'mid', startX: 113, endX: 100, endY: 20, frequency: 632, gain: 12 },
        { band: 'high', startX: 173, endX: 180, endY: 60, frequency: 10024, gain: -12 },
    ])('routes the $band band drag and stops after release', ({ band, startX, endX, endY, frequency, gain }) => {
        const onParamChange = vi.fn();
        render(
            <EQCurve
                lowGain={0}
                lowFreq={120}
                lowQ={0.7}
                midGain={0}
                midFreq={1000}
                midQ={1}
                highGain={0}
                highFreq={8000}
                highQ={0.7}
                onParamChange={onParamChange}
            />
        );
        const canvas = screen.getByRole('img', { name: 'EQ frequency response — drag band dots to adjust' });

        fireEvent.pointerDown(canvas, { clientX: startX, pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: endX, clientY: endY, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            [`eq-${band}-freq`, frequency],
            [`eq-${band}-gain`, gain],
        ]);

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
        expect(onParamChange).toHaveBeenCalledTimes(2);
    });
});
