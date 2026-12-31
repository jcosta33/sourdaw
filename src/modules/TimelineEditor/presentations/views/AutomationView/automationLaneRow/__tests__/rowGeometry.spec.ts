import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';
import { getAutomationValueAtBeat } from '#/modules/Automation/useCases';

import { type AutomationLane, type AutomationPoint } from '../../../../../models/AutomationViewTypes';
import { buildLaneGeometry, buildRowPathSegments, visibleLanePoints } from '../rowGeometry';

const PIXELS_PER_BEAT = 1000;
const PROBES_PER_BEAT = 200;

const smoothPoint = (beat: number, value: number): AutomationPoint => ({ beat, value, curve: 'smooth', tension: 0 });

const lane: AutomationLane = {
    id: 'lane-1',
    trackId: 'track-1',
    parameterId: 'pan',
    parameterName: 'Pan',
    points: [smoothPoint(0, 0.2), smoothPoint(3, 0.7), smoothPoint(4, 0.3), smoothPoint(5, 0.8), smoothPoint(8, 0.2)],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};

type Vertex = [number, number];

/** The end points of the `M x y` and `L x y` commands of a path. */
function readVertices(path: string): Vertex[] {
    return Array.from(path.matchAll(/[ML] (\S+) (\S+)/g), (match) => [Number(match[1]), Number(match[2])]);
}

function heightAt(line: readonly Vertex[], x: number): number {
    const endIndex = line.findIndex(([vertexX]) => vertexX >= x);
    const end = line[endIndex];
    if (end === undefined) {
        throw new Error(`The drawn line stops short of x ${x}`);
    }
    const start = line[endIndex - 1];
    if (start === undefined) {
        return end[1];
    }
    const share = (x - start[0]) / (end[0] - start[0]);
    return start[1] + (end[1] - start[1]) * share;
}

describe('buildRowPathSegments', () => {
    beforeEach(() => {
        automationStore.set({ lanes: [lane] });
    });

    afterEach(() => {
        automationStore.set({ lanes: [] });
    });

    it.each([
        { name: 'every point in view', viewStart: 0, viewBeats: 8, firstBeat: 0, lastBeat: 8 },
        { name: 'the first and last points out of view', viewStart: 3, viewBeats: 2, firstBeat: 3, lastBeat: 5 },
    ])(
        'should draw smooth stretches within 1 px of what plays with $name',
        ({ viewStart, viewBeats, firstBeat, lastBeat }) => {
            const geometry = buildLaneGeometry({
                lane,
                pixelsPerBeat: PIXELS_PER_BEAT,
                scrollX: viewStart * PIXELS_PER_BEAT,
                containerWidth: viewBeats * PIXELS_PER_BEAT,
            });
            const [segment] = buildRowPathSegments({
                lane,
                visiblePoints: visibleLanePoints(lane, geometry),
                beatToX: geometry.beatToX,
                valueToY: geometry.valueToY,
            });
            const drawn = readVertices(segment?.pathD ?? '');

            let largestGap = 0;
            for (let probe = 0; probe <= (lastBeat - firstBeat) * PROBES_PER_BEAT; probe++) {
                const beat = firstBeat + probe / PROBES_PER_BEAT;
                const played = getAutomationValueAtBeat(lane.id, beat);
                if (played === null) {
                    throw new Error(`Expected the lane to play a value at beat ${beat}`);
                }
                const gap = Math.abs(heightAt(drawn, geometry.beatToX(beat)) - geometry.valueToY(played));
                largestGap = Math.max(largestGap, gap);
            }

            expect(largestGap).toBeLessThanOrEqual(1);
        }
    );
});
