import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';

import { describeSubgraphPrintInput } from '../describeSubgraphPrintInput';
import { getAutoDetectedTailSeconds } from '../getAutoDetectedTailSeconds';
import { getDeviceChainTailSeconds } from '../getDeviceChainTailSeconds';
import { selectSubgraphPrintInput, type SubgraphPrintInputSource } from '../selectSubgraphPrintInput';

function tailForDeviceType(deviceType: string) {
    return getPluginById(deviceType)?.tail;
}

const synth = {
    id: 'synth-1',
    name: 'Synth',
    type: 'builtin-synth',
    bypassed: false,
    parameterValues: { release: 0.3, filterCutoff: 3000 },
};

const track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'midi',
    muted: false,
    soloed: false,
    disabled: false,
    gain: 0.8,
    pan: 0,
    clips: [],
    devices: [synth],
    sends: [],
    outputId: 'master',
    freezeState: { status: 'unfrozen' },
    automationMode: 'read',
    parentId: null,
    vcaGroupId: null,
    midiFx: [],
    followChordTrack: false,
} as unknown as Track;

function releaseLane(overrides: Record<string, unknown> = {}) {
    return {
        id: 'lane-1',
        trackId: 'track-1',
        parameterId: 'synth-1:release',
        parameterName: 'Release',
        points: [
            { beat: 0, value: 0.3, curve: 'linear', tension: 0 },
            { beat: 8, value: 4, curve: 'linear', tension: 0 },
        ],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0.001,
        maxValue: 5,
        ...overrides,
    };
}

function chainSeconds(lanes: ReturnType<typeof releaseLane>[]): number {
    return getDeviceChainTailSeconds({
        devices: [synth],
        tailForDeviceType,
        hostedTailSamplesByInstanceId: {},
        engineSampleRate: 48_000,
        automationLanes: lanes,
    }).seconds;
}

describe('the render tail of a synth whose release is automated', () => {
    const stored = chainSeconds([]);

    it('reserves the longest release the lane reaches', () => {
        expect(chainSeconds([releaseLane()])).toBeCloseTo(stored + 3.7, 6);
    });

    it('bounds a curve that can leave its points by the lane range', () => {
        const curved = releaseLane({
            points: [
                { beat: 0, value: 0.3, curve: 'smooth', tension: 0 },
                { beat: 8, value: 1, curve: 'smooth', tension: 0 },
            ],
        });

        expect(chainSeconds([curved])).toBeCloseTo(stored + 4.7, 6);
    });

    it('bounds a point past the lane range by that range', () => {
        const past = releaseLane({ points: [{ beat: 0, value: 100, curve: 'linear', tension: 0 }] });

        expect(chainSeconds([past])).toBeCloseTo(stored + 4.7, 6);
    });

    it.each([
        ['is disabled', releaseLane({ enabled: false })],
        ['stays under the stored release', releaseLane({ points: [{ beat: 0, value: 0.1, curve: 'linear' }] })],
        ['drives another setting', releaseLane({ parameterId: 'synth-1:filterCutoff' })],
    ])('keeps the stored release when the lane %s', (_name, lane) => {
        expect(chainSeconds([lane])).toBe(stored);
    });

    it('sizes an export from the lanes of the track', () => {
        const seconds = (lanes: ReturnType<typeof releaseLane>[]) =>
            getAutoDetectedTailSeconds({
                tailForDeviceType,
                hostedTailSamplesByInstanceId: {},
                engineSampleRate: 48_000,
                honorMuted: false,
                tracks: [track],
                automationLanes: lanes,
            }).seconds;

        expect(seconds([releaseLane()])).toBeCloseTo(seconds([]) + 3.7, 6);
    });
});

describe('what a frozen synth track signs', () => {
    function signed(lanes: ReturnType<typeof releaseLane>[]) {
        const source = {
            tracks: { tracks: [track] },
            midi: null,
            automationLanes: lanes,
            sidechainRoutes: [],
            vcaGroups: [],
            takeLanes: null,
            gainEnvelopes: {},
            adjustmentLayers: [],
            modulators: [],
        } as unknown as SubgraphPrintInputSource;
        const input = selectSubgraphPrintInput({ targetTrackId: 'track-1', renderTracks: [track], source });
        return describeSubgraphPrintInput(input, (content) => content);
    }

    it.each(['synth-1:release', 'synth-1:gain'])('changes with a point of the lane on %s', (parameterId) => {
        const before = releaseLane({ parameterId });
        const after = releaseLane({
            parameterId,
            points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
        });

        expect(signed([before]).automationLanes).toHaveLength(1);
        expect(signed([after]).automationLanes).not.toEqual(signed([before]).automationLanes);
    });
});

describe('the render tail of a synth with mapped release', () => {
    const releasePlan = {
        targetTrackId: 'track-1',
        deviceId: 'synth-1',
        parameterId: 'release',
        paramMax: 5,
        canIncrease: true,
    };

    function chain(
        plans: readonly (typeof releasePlan)[],
        devices: Parameters<typeof getDeviceChainTailSeconds>[0]['devices'] = [synth]
    ) {
        return getDeviceChainTailSeconds({
            devices,
            tailForDeviceType,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: 48_000,
            modulatorPlans: plans,
        }).seconds;
    }

    it('reserves the release upper bound for freeze and auto export', () => {
        const stored = chain([]);
        expect(chain([releasePlan])).toBeCloseTo(stored + 4.7, 6);
        const exportTail = (modulatorPlans: readonly (typeof releasePlan)[]) =>
            getAutoDetectedTailSeconds({
                tailForDeviceType,
                hostedTailSamplesByInstanceId: {},
                engineSampleRate: 48_000,
                honorMuted: false,
                tracks: [track],
                modulatorPlans,
            }).seconds;
        expect(exportTail([releasePlan])).toBeCloseTo(exportTail([]) + 4.7, 6);
    });

    it('reserves the mapped release for a legacy synth without a stored release', () => {
        const legacy = { ...synth, parameterValues: { filterCutoff: 3000 } };
        expect(chain([releasePlan], [legacy])).toBeCloseTo(chain([], [legacy]) + 4.7, 6);
    });

    it('leaves inert, unrelated and bypassed routes at their existing estimate', () => {
        const stored = chain([]);
        expect(chain([{ ...releasePlan, canIncrease: false }])).toBe(stored);
        expect(chain([{ ...releasePlan, parameterId: 'filterCutoff' }])).toBe(stored);
        expect(chain([{ ...releasePlan, deviceId: 'other' }])).toBe(stored);
        expect(chain([releasePlan], [{ ...synth, bypassed: true }])).toBe(chain([], [{ ...synth, bypassed: true }]));
        const exportTail = getAutoDetectedTailSeconds({
            tailForDeviceType,
            hostedTailSamplesByInstanceId: {},
            engineSampleRate: 48_000,
            honorMuted: false,
            tracks: [track],
            modulatorPlans: [{ ...releasePlan, targetTrackId: 'other' }],
        });
        expect(exportTail.seconds).toBe(
            getAutoDetectedTailSeconds({
                tailForDeviceType,
                hostedTailSamplesByInstanceId: {},
                engineSampleRate: 48_000,
                honorMuted: false,
                tracks: [track],
            }).seconds
        );
    });
});
