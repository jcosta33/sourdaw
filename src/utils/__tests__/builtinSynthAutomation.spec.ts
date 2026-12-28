import { describe, expect, it } from 'vitest';

import { resolveLinkedLane } from '../automationLaneLink';
import { projectBuiltinSynthAutomation } from '../builtinSynthAutomation';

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

/** The parameters driven during a note that spans the whole arrangement these cases use. */
function drivenBy(projection: ReturnType<typeof project>, startBeat = 0, endBeat = 16): string[] {
    return Array.from(projection?.parametersDrivenDuring(startBeat, endBeat) ?? []);
}

describe('projectBuiltinSynthAutomation', () => {
    it('follows a track lane addressed to the synth', () => {
        const projection = project([lane('a', CUTOFF, 800)]);

        expect(drivenBy(projection)).toEqual(['filterCutoff']);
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

    it('drives nothing while the synth is bypassed', () => {
        expect(project([lane('a', CUTOFF, 800)], { devices: [{ ...synth, bypassed: true }, other] })).toBeNull();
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
        expect(drivenBy(project([lane('synth', 'synth-1:gain', 800)], overrides))).toEqual(['gain']);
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

describe('projectBuiltinSynthAutomation after a clip lane has ended', () => {
    const clips = [
        { id: 'first', startBeat: 1, endBeat: 2 },
        { id: 'second', startBeat: 4, endBeat: 8 },
        { id: 'third', startBeat: 10, endBeat: 12 },
    ];
    const first = lane('first-lane', CUTOFF, 100, { clipId: 'first' });
    const second = lane('second-lane', CUTOFF, 200, { clipId: 'second' });
    const third = lane('third-lane', CUTOFF, 300, { clipId: 'third' });

    const cutoffAt = (projection: ReturnType<typeof project>, beats: readonly number[]) =>
        beats.map((beat) => projection?.valueAtBeat('filterCutoff', beat));

    it('holds the stored value before any clip has ended', () => {
        expect(cutoffAt(project([first, second], { clips }), [0, 0.999])).toEqual([5000, 5000]);
    });

    it('keeps the lane of the clip that ended most recently until the next clip covers the beat', () => {
        const projection = project([second, first], { clips });

        expect(cutoffAt(projection, [1.5, 3, 4, 8, 9, 100])).toEqual([100, 100, 200, 200, 200, 200]);
    });

    it('reads an ended clip lane at its clip end', () => {
        const projection = project([first], { clips, evaluateAutomationValue: (_laneId, beat) => beat * 1000 });

        expect(cutoffAt(projection, [1.5, 2, 7])).toEqual([1500, 2000, 2000]);
    });

    it('gives the last lane in lane order the tie between clips ending on one beat', () => {
        const sameEnd = [...clips, { id: 'other-first', startBeat: 0, endBeat: 2 }];
        const otherFirst = lane('other-first-lane', CUTOFF, 150, { clipId: 'other-first' });

        expect(cutoffAt(project([first, otherFirst], { clips: sameEnd }), [3])).toEqual([150]);
        expect(cutoffAt(project([otherFirst, first], { clips: sameEnd }), [3])).toEqual([100]);
    });

    it('puts a covering clip lane above a track lane, and a track lane above an ended clip lane', () => {
        const projection = project([first, second, third, lane('track', CUTOFF, 900)], { clips });

        expect(cutoffAt(projection, [0, 1.5, 3, 6, 9, 11, 13])).toEqual([900, 100, 900, 200, 900, 300, 900]);
    });

    it('does not keep a clip lane that is being recorded', () => {
        const recording = lane('recording', CUTOFF, 200, { clipId: 'second' });
        const projection = project([recording], { clips, isAutomationRecording: () => true });

        expect(cutoffAt(projection, [6, 9])).toEqual([5000, 5000]);
    });

    it('keeps a linked clip lane, read from its source', () => {
        const source = lane('source', 'delay-1:filterCutoff', 4000);
        const linked = lane('linked', CUTOFF, 0, {
            points: [],
            linkedLaneId: 'source',
            linkScale: 0.5,
            clipId: 'second',
        });

        expect(cutoffAt(project([source, linked], { clips }), [9])).toEqual([2000]);
    });
});

describe('projectBuiltinSynthAutomation with a value a sounding voice holds', () => {
    // Stored 5000, held 700: each case names which of the two, or which lane, the voice reads.
    const clips = [
        { id: 'first', startBeat: 1, endBeat: 2 },
        { id: 'second', startBeat: 4, endBeat: 8 },
    ];
    const first = lane('first-lane', CUTOFF, 100, { clipId: 'first' });
    const second = lane('second-lane', CUTOFF, 200, { clipId: 'second' });
    const held = { value: 700, clipLaneId: 'second-lane' };

    it('reads the held value ahead of the clip lane, and the stored value when none is held', () => {
        const projection = project([second], { clips });

        expect(projection?.readAtBeat('filterCutoff', 2, held).value).toBe(700);
        expect(projection?.valueAtBeat('filterCutoff', 2)).toBe(5000);
    });

    it.each([
        ['a track lane applies', [second, lane('track', CUTOFF, 900)], 2, 900],
        ['an earlier clip has ended', [first, second], 3, 100],
        ['a clip lane covers the beat', [second], 6, 200],
    ])('leaves the held value unread when %s', (_name, lanes, beat, expected) => {
        expect(project(lanes, { clips })?.readAtBeat('filterCutoff', beat, held).value).toBe(expected);
    });

    it('reads the stored value, not the held one, while the lane ahead is being recorded', () => {
        const projection = project([second], { clips, isAutomationRecording: () => true });

        expect(projection?.readAtBeat('filterCutoff', 2, held).value).toBe(5000);
    });
});

describe('projectBuiltinSynthAutomation with the clip lane that supplied a held value', () => {
    const clips = [
        { id: 'first', startBeat: 1, endBeat: 2 },
        { id: 'second', startBeat: 4, endBeat: 8 },
        { id: 'third', startBeat: 10, endBeat: 12 },
    ];
    const second = lane('second-lane', CUTOFF, 200, { clipId: 'second' });
    const third = lane('third-lane', CUTOFF, 300, { clipId: 'third' });

    /** What a voice read at `beat`, then what it reads at beat 2, ahead of every clip left, once `lanes` change. */
    function readThenChange(
        before: readonly FixtureLane[],
        beat: number,
        after: readonly FixtureLane[],
        afterClips = clips
    ) {
        const read = project(before, { clips })?.readAtBeat('filterCutoff', beat);
        return project(after, { clips: afterClips })?.readAtBeat('filterCutoff', 2, read);
    }

    it.each([
        ['inside its clip', 6],
        ['after its clip ended', 9],
    ])('keeps a value read %s, read after read, while that lane lies ahead', (_name, beat) => {
        const projection = project([second, third], { clips });
        const read = projection?.readAtBeat('filterCutoff', beat);
        const kept = projection?.readAtBeat('filterCutoff', 2, read);

        expect(kept?.value).toBe(200);
        expect(projection?.readAtBeat('filterCutoff', 2, kept).value).toBe(200);
    });

    it('releases a value a track lane supplied once that lane is disabled', () => {
        const track = lane('track', CUTOFF, 900);

        const after = readThenChange([second, track], 2, [second, { ...track, enabled: false }]);

        expect(after?.value).toBe(5000);
    });

    it.each([
        ['disabled', [{ ...second, enabled: false }, third], clips],
        ['deleted', [third], clips],
        ['retargeted', [{ ...second, parameterId: 'synth-1:gain' }, third], clips],
        ['left without its clip', [second, third], clips.filter((clip) => clip.id !== 'second')],
    ])('releases a clip lane value once that lane is %s, with another clip lane ahead', (_name, after, afterClips) => {
        expect(readThenChange([second, third], 6, after, afterClips)?.value).toBe(5000);
    });
});

describe('projectBuiltinSynthAutomation parametersDrivenDuring', () => {
    // The fixture clip spans beats 4 to 8.
    const clipLane = lane('clip-lane', CUTOFF, 900, { clipId: 'clip' });

    it.each([
        ['starts before the clip and ends inside it', 3, 5],
        ['starts inside the clip and ends after it', 7, 9],
        ['lies inside the clip', 5, 6],
        ['contains the clip', 0, 16],
    ])('counts a clip lane for a note that %s', (_name, startBeat, endBeat) => {
        expect(drivenBy(project([clipLane]), startBeat, endBeat)).toEqual(['filterCutoff']);
    });

    it.each([
        ['ends before the clip', 0, 3],
        ['starts after the clip', 9, 12],
        ['ends exactly on the clip start', 2, 4],
        ['starts exactly on the clip end', 8, 10],
    ])('leaves out a clip lane for a note that %s', (_name, startBeat, endBeat) => {
        expect(drivenBy(project([clipLane]), startBeat, endBeat)).toEqual([]);
    });

    it('counts a track lane with material for any note', () => {
        expect(drivenBy(project([lane('a', CUTOFF, 800)]), 100, 101)).toEqual(['filterCutoff']);
    });

    it('leaves out a lane linked to an empty or missing source', () => {
        const empty = lane('empty', 'delay-1:filterCutoff', 4000, { points: [] });
        const toEmpty = lane('to-empty', CUTOFF, 0, { points: [], linkedLaneId: 'empty' });
        const toMissing = lane('to-missing', 'synth-1:gain', 0, { points: [], linkedLaneId: 'nowhere' });

        expect(drivenBy(project([empty, toEmpty, toMissing]))).toEqual([]);
    });

    it('leaves out a disabled lane and keeps its enabled sibling parameter', () => {
        const projection = project([lane('a', CUTOFF, 800, { enabled: false }), lane('b', 'synth-1:gain', 0.5)]);

        expect(drivenBy(projection)).toEqual(['gain']);
    });

    it('still counts a lane that is being recorded', () => {
        const projection = project([lane('a', CUTOFF, 800)], { isAutomationRecording: () => true });

        expect(drivenBy(projection)).toEqual(['filterCutoff']);
    });
});

describe('modulation of built-in synth voices', () => {
    const plan = {
        targetTrackId: 'track',
        deviceId: 'synth-1',
        parameterId: 'filterCutoff',
        paramMin: 20,
        paramMax: 20_000,
        canModulate: true,
        deltaAtBeat: (beat: number) => (beat < 1 ? 2000 : -1000),
    };

    it('follows a mapped parameter with no lane and keeps modulation active when lanes are off', () => {
        const projection = project([lane('a', CUTOFF, 800)], { automationMode: 'off', modulators: [plan] });
        const parameters = projection?.parametersForNote(0, 2);
        expect(Array.from(parameters?.laneParams ?? [])).toEqual([]);
        expect(Array.from(parameters?.followedParams ?? [])).toEqual(['filterCutoff']);
        expect(projection?.modulatedValueAtBeat('filterCutoff', 0, 5000)).toBe(7000);
        expect(projection?.modulatedValueAtBeat('filterCutoff', 1, 5000)).toBe(4000);
    });

    it('adds multiple signed offsets once to a base and clamps to the declared range', () => {
        const projection = project([], {
            modulators: [plan, { ...plan, deltaAtBeat: () => -500 }],
        });
        expect(projection?.modulatedValueAtBeat('filterCutoff', 0, 19_000)).toBe(20_000);
        expect(projection?.modulatedValueAtBeat('filterCutoff', 1, 500)).toBe(20);
        expect(projection?.modulatedValueAtBeat('gain', 0, 0.3)).toBe(0.3);
    });

    it('leaves disabled, foreign and bypassed mappings out of the followed voice', () => {
        expect(project([], { modulators: [{ ...plan, canModulate: false }] })).toBeNull();
        expect(project([], { modulators: [{ ...plan, targetTrackId: 'other' }] })).toBeNull();
        expect(project([], { modulators: [{ ...plan, deviceId: 'other' }] })).toBeNull();
        expect(project([], { devices: [{ ...synth, bypassed: true }], modulators: [plan] })).toBeNull();
    });

    it('admits a resolved mapping when a legacy device lacks the persisted parameter key', () => {
        const projection = project([], {
            devices: [{ ...synth, parameterValues: {} }],
            modulators: [plan],
        });
        expect(drivenBy(projection)).toEqual(['filterCutoff']);
        expect(projection?.modulatedValueAtBeat('filterCutoff', 0, 5000)).toBe(7000);
    });

    it('identifies an ended clip lane separately from a mapping on a later note', () => {
        const projection = project([lane('clip-lane', CUTOFF, 900, { clipId: 'clip' })], { modulators: [plan] });
        const parameters = projection?.parametersForNote(9, 12);
        expect(Array.from(parameters?.laneParams ?? [])).toEqual([]);
        expect(Array.from(parameters?.followedParams ?? [])).toEqual(['filterCutoff']);
        expect(projection?.readAtBeat('filterCutoff', 9).value).toBe(900);
        expect(projection?.modulatedValueAtBeat('filterCutoff', 9, 5000)).toBe(4000);
    });
});
