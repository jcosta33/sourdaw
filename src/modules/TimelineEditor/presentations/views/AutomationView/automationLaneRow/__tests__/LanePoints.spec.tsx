import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type AutomationLane, type AutomationPoint } from '../../../../../models/AutomationViewTypes';
import { LanePoints } from '../LanePoints';
import { buildLaneGeometry, keyPoints } from '../rowGeometry';

const points: AutomationPoint[] = [
    { beat: 2, value: 0.25, curve: 'linear', tension: 0 },
    { beat: 6, value: 0.75, curve: 'linear', tension: 0 },
];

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

const handlers = {
    onPointMouseDown: vi.fn(),
    onPointDoubleClick: vi.fn(),
    onPointContextMenu: vi.fn(),
    onPointMouseEnter: vi.fn(),
    onPointMouseLeave: vi.fn(),
    onTensionMouseDown: vi.fn(),
};

type PointStates = { selectedPoints?: number[]; hoveredBeat?: number; dragPointBeat?: number };

/** For each point, whether it wears the chosen ring. */
const ringsDrawn = ({ selectedPoints = [], hoveredBeat, dragPointBeat }: PointStates): boolean[] => {
    const { container } = render(
        <svg>
            <LanePoints
                visiblePoints={keyPoints(points)}
                geometry={buildLaneGeometry({ lane, pixelsPerBeat: 20, scrollX: 0, containerWidth: 200 })}
                lineColor="#579aca"
                dragPointBeat={dragPointBeat ?? null}
                hoveredBeat={hoveredBeat ?? null}
                selectedPoints={selectedPoints}
                handlers={handlers}
            />
        </svg>
    );
    return Array.from(
        container.querySelectorAll('[data-auto-point]'),
        (group) => group.querySelector('[data-chosen-ring]') !== null
    );
};

describe('LanePoints', () => {
    it('rings the chosen point and no other', () => {
        expect(ringsDrawn({ selectedPoints: [2] })).toEqual([true, false]);
    });

    it.each([
        { name: 'hovered', states: { hoveredBeat: 2 } },
        { name: 'dragged', states: { dragPointBeat: 2 } },
    ])('leaves a $name point that is not chosen without a ring', ({ states }) => {
        expect(ringsDrawn(states)).toEqual([false, false]);
    });
});
