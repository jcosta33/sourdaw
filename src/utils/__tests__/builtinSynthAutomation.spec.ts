import { describe, expect, it } from 'vitest';

import { projectBuiltinSynthAutomation } from '../builtinSynthAutomation';
import { resolveLinkedLane } from '../automationLaneLink';

type ProjectionInput = Parameters<typeof projectBuiltinSynthAutomation>[0];
type Lane = ProjectionInput['lanes'][number];

/** A lane holding `value` on the span between its first and last point beats. */
type FixtureLane = Lane & { value: number };

function lane(id: string, parameterId: string, value: number, overrides: Partial<FixtureLane> = {}): FixtureLane {
    return {
        id,
        trackId: 'track',
        parameterId,
        enabled: true,
        points: [{ beat: 0 }, { beat: 16 }],
        value,
        ...overrides,
    };
}

const synth = { id: 'synth-1', type: 'builtin-synth', parameterValues: { filterCutoff: 5000, gain: 0.3 } };
const other = { id: 'delay-1', type: 'builtin-delay', parameterValues: { filterCutoff: 1, gain: 1 } };

function project(lanes: readonly FixtureLane[], overrides: Partial<ProjectionInput> = {}) {
    const byId = new Map(lanes.map((entry) => [entry.id, entry]));
    return projectBuiltinSynthAutomation({
        trackId: 'track',
        automationMode: 'read',
        devices: [synth, other],
        synthDeviceId: 'synth-1',
        clips: [{ id: 'clip', startBeat: 4, endBeat: 8 }],
        lanes,
        evaluateAutomationValue: (laneId) => {
            const resolved = resolveLinkedLane(laneId, (id) => byId.get(id));
            const source = resolved ? byId.get(resolved.sourceLaneId) : undefined;
            return resolved && source ? source.value * resolved.scale : null;
        },
        acceptsParameter: (device, parameterId) => device.parameterValues[parameterId] !== undefined,
        clampValue: (_parameterId, value) => Math.max(20, Math.min(20000, value)),
        baseValue: () => 5000,
        ...overrides,
    });
}

const CUTOFF = 'synth-1:filterCutoff';

describe('projectBuiltinSynthAutomation', () => {
    it('follows a track lane addressed to the synth', () => {
        const projection = project([lane('a', CUTOFF, 800)]);

        expect(Array.from(projection?.parameterIds ?? [])).toEqual(['filterCutoff']);
        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(800);
    });

    it('returns null when no lane targets the synth', () => {
        expect(project([])).toBeNull();
    });

    it('does not let a disabled lane drive', () => {
        const projection = project([lane('a', CUTOFF, 800), lane('b', CUTOFF, 900, { enabled: false })]);

        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(800);
        expect(project([lane('b', CUTOFF, 900, { enabled: false })])).toBeNull();
    });

    it('drives nothing while the track automation mode is off', () => {
        expect(project([lane('a', CUTOFF, 800)], { automationMode: 'off' })).toBeNull();
    });

    it('lets a clip lane beat a track lane inside its window, both bounds included', () => {
        const projection = project([lane('clip', CUTOFF, 900, { clipId: 'clip' }), lane('track', CUTOFF, 800)]);

        expect(projection?.valueAtBeat('filterCutoff', 3.999)).toBe(800);
        expect(projection?.valueAtBeat('filterCutoff', 4)).toBe(900);
        expect(projection?.valueAtBeat('filterCutoff', 8)).toBe(900);
        expect(projection?.valueAtBeat('filterCutoff', 8.001)).toBe(800);
    });

    it('gives the last lane in lane order the tie', () => {
        const tracks = project([lane('z', CUTOFF, 800), lane('a', CUTOFF, 900)]);
        const clips = project([lane('z', CUTOFF, 300, { clipId: 'clip' }), lane('a', CUTOFF, 400, { clipId: 'clip' })]);

        expect(tracks?.valueAtBeat('filterCutoff', 2)).toBe(900);
        expect(clips?.valueAtBeat('filterCutoff', 6)).toBe(400);
    });

    it('makes a track lane covering no span yield to a sibling with material', () => {
        const flat = lane('flat', CUTOFF, 900, { points: [{ beat: 2 }, { beat: 2 }] });

        expect(project([lane('curve', CUTOFF, 800), flat])?.valueAtBeat('filterCutoff', 2)).toBe(800);
        expect(project([flat])?.valueAtBeat('filterCutoff', 2)).toBe(900);
    });

    it('drives a linked lane from its source, scaled', () => {
        const source = lane('source', 'delay-1:filterCutoff', 4000);
        const follower = lane('follower', CUTOFF, 0, { points: [], linkedLaneId: 'source', linkScale: 0.5 });

        expect(project([source, follower])?.valueAtBeat('filterCutoff', 2)).toBe(2000);
    });

    it('falls back to the base value while the lane is being recorded', () => {
        const projection = project([lane('a', CUTOFF, 800)], {
            isAutomationRecording: (trackId, parameterId) => trackId === 'track' && parameterId === CUTOFF,
        });

        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(5000);
    });

    it("leaves a bare 'gain' lane to the track and takes '<deviceId>:gain' for the synth", () => {
        const acceptsOnlySynthGain: ProjectionInput['acceptsParameter'] = (device, parameterId) =>
            device.id === 'synth-1' && parameterId === 'gain';
        const overrides = { acceptsParameter: acceptsOnlySynthGain, baseValue: () => 0.3 };

        expect(project([lane('track', 'gain', 800)], overrides)).toBeNull();
        expect(Array.from(project([lane('synth', 'synth-1:gain', 800)], overrides)?.parameterIds ?? [])).toEqual([
            'gain',
        ]);
    });

    it('never reads a pan or send lane as a synth parameter', () => {
        const acceptsEverything: ProjectionInput['acceptsParameter'] = (device) => device.id === 'synth-1';

        expect(
            project([lane('p', 'pan', 1), lane('s', 'send:bus', 1)], { acceptsParameter: acceptsEverything })
        ).toBeNull();
    });

    it('clamps to the declared range', () => {
        expect(project([lane('a', CUTOFF, 90000)])?.valueAtBeat('filterCutoff', 2)).toBe(20000);
        expect(project([lane('a', CUTOFF, -5)])?.valueAtBeat('filterCutoff', 2)).toBe(20);
    });

    it('does not let a non-finite or missing value drive', () => {
        const projection = project([lane('a', CUTOFF, 800), lane('b', CUTOFF, Number.NaN)]);

        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(800);
        expect(
            project([lane('a', CUTOFF, 800)], { evaluateAutomationValue: () => null })?.valueAtBeat('filterCutoff', 2)
        ).toBe(5000);
    });

    it('ignores a lane for another device or another track', () => {
        const projection = project([
            lane('a', CUTOFF, 800),
            lane('other-device', 'delay-1:filterCutoff', 900),
            lane('other-track', CUTOFF, 700, { trackId: 'elsewhere' }),
        ]);

        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(800);
        expect(project([lane('other-device', 'delay-1:filterCutoff', 900)])).toBeNull();
    });
});
