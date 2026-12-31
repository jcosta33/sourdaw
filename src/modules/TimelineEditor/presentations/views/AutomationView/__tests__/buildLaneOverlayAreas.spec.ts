import { describe, expect, it } from 'vitest';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { buildLaneOverlayAreas } from '../automationLaneRow/buildLaneOverlayAreas';
import { buildLaneGeometry } from '../automationLaneRow/rowGeometry';

const cutoffLane: AutomationLane = {
    id: 'lane-1',
    trackId: 'track-1',
    parameterId: 'cutoff',
    parameterName: 'Cutoff',
    minValue: 20,
    maxValue: 20000,
    points: [],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
};

const HEADING_GAP = 6;
const BADGE_PADDING = 14;
const BADGE_CHARACTER_WIDTH = 6.2;

const headingRight = (currentValue: number | null, isDrawMode = false): number =>
    buildLaneOverlayAreas({
        width: 800,
        lane: cutoffLane,
        geometry: buildLaneGeometry({ lane: cutoffLane, pixelsPerBeat: 12, scrollX: 0, containerWidth: 800 }),
        parameterUnit: 'Hz',
        currentValue,
        isDrawMode,
        isCollapsible: false,
        selectedCount: 0,
    })[0]!.right;

describe('buildLaneOverlayAreas', () => {
    it('keeps the same room for the heading whatever value it is showing', () => {
        // "20 Hz" now, and playback can write "999.9 Hz" into the heading without a render.
        expect(headingRight(20)).toBe(headingRight(999.9));
        const valueBadgeRoom = HEADING_GAP + BADGE_PADDING + '999.9 Hz'.length * BADGE_CHARACTER_WIDTH;
        expect(headingRight(20) - headingRight(null)).toBeGreaterThanOrEqual(valueBadgeRoom);
    });

    it('keeps the width of its wide capitals for the draw badge', () => {
        expect(headingRight(null, true) - headingRight(null)).toBeCloseTo(HEADING_GAP + 33 + BADGE_PADDING, 5);
    });
});
