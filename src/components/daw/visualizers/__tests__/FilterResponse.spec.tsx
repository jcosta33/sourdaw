import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { FilterResponse } from '../FilterResponse';

describe('FilterResponse', () => {
    it('should render canvas', () => {
        const { container } = render(<FilterResponse cutoff={1000} resonance={0.7} filterType={0} />);
        expect(container.querySelector('canvas')).toBeInTheDocument();
    });

    it('changes cutoff and resonance while dragging and stops after release', () => {
        const onParamChange = vi.fn();
        render(<FilterResponse cutoff={1000} resonance={0.7} filterType={0} onParamChange={onParamChange} />);
        const canvas = screen.getByRole('img', {
            name: 'Filter frequency response — drag to adjust cutoff and resonance',
        });

        fireEvent.pointerDown(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 100, clientY: 20, pointerId: 1 });
        expect(onParamChange.mock.calls).toEqual([
            ['filterCutoff', 632],
            ['filterResonance', 15],
        ]);

        fireEvent.pointerUp(canvas, { pointerId: 1 });
        fireEvent.pointerMove(canvas, { clientX: 50, clientY: 60, pointerId: 1 });
        expect(onParamChange).toHaveBeenCalledTimes(2);
    });
});
