import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { AutomationLaneRow } from '../AutomationLaneRow';

// A point every second beat from 0 to 60.
const points: AutomationPoint[] = Array.from({ length: 31 }, (_, index) => ({
    beat: index * 2,
    value: (index % 4) / 4,
    curve: 'linear',
    tension: 0,
}));

const lane: AutomationLane = {
    id: 'lane-1',
    trackId: 'track-1',
    parameterId: 'pan',
    parameterName: 'Pan',
    points,
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};

describe('AutomationLaneRow view range', () => {
    afterEach(() => {
        cleanup();
    });

    it('draws only the stretches that reach the view, with several left out on both sides', () => {
        // 20px per beat shows beats 20 to 40, and two more beats count as in view on each side.
        const { container } = render(
            <TooltipProvider>
                <AutomationLaneRow
                    lane={lane}
                    trackColor="#579aca"
                    pixelsPerBeat={20}
                    scrollX={400}
                    containerWidth={400}
                />
            </TooltipProvider>
        );

        const drawn = Array.from(container.querySelectorAll('[data-curve-segment]'), (segment) =>
            segment.getAttribute('data-curve-segment')
        );
        // From the stretch ending on beat 18 to the one starting on beat 42.
        expect(drawn).toEqual(Array.from({ length: 14 }, (_, index) => `${16 + index * 2}:0`));
    });
});
