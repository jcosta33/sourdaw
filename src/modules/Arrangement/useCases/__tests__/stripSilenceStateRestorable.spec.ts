import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { automationStore } from '#/modules/Automation/stores';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { type StripSilenceActionSnapshot } from '../../events/arrangementClipSnapshots';
import { defaultGainEnvelopeStoreState, gainEnvelopeStore } from '../../stores/gainEnvelopeStore';
import { defaultTrackState, trackStore } from '../../stores/trackStore';
import { warpStateStore } from '../../stores/warpStates';
import { stripSilenceStateRestorable } from '../stripSilenceStateRestorable';

const BASE_CLIP = ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 4, audioBufferId: 'buf-1' });
const REPLACEMENT_CLIP = ClipDummy.create({
    id: 's1',
    trackId: 't1',
    startBeat: 0,
    endBeat: 2,
    audioBufferId: 'buf-1',
});

const BASE_LANE = {
    id: 'lane-1',
    trackId: 't1',
    clipId: 'c1',
    parameterId: 'gain',
    parameterName: 'Gain',
    points: [{ id: 'p1', beat: 0.5, value: 0.5, curve: 'linear' as const, tension: 0 }],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};

const BASE_WARP = {
    enabled: true,
    markers: [{ id: 'm1', originalBeat: 1, warpedBeat: 1 }],
    stretchMode: 'repitch' as const,
    originalTempo: 120,
};

function makeSnapshots(): { expected: StripSilenceActionSnapshot; replacement: StripSilenceActionSnapshot } {
    return {
        expected: {
            trackId: 't1',
            clips: [structuredClone(BASE_CLIP)],
            clipOrder: ['c1'],
            clipSatellites: [
                { clipId: 'c1', gainEnvelope: null, warpState: structuredClone(BASE_WARP) },
                { clipId: 's1', gainEnvelope: null, warpState: null },
            ],
            clipAutomationLanes: [structuredClone(BASE_LANE)],
        },
        replacement: {
            trackId: 't1',
            clips: [structuredClone(REPLACEMENT_CLIP)],
            clipOrder: ['s1'],
            clipSatellites: [
                { clipId: 'c1', gainEnvelope: null, warpState: null },
                { clipId: 's1', gainEnvelope: null, warpState: structuredClone(BASE_WARP) },
            ],
            clipAutomationLanes: [{ ...structuredClone(BASE_LANE), id: 'lane-2', clipId: 's1' }],
        },
    };
}

describe('stripSilenceStateRestorable', () => {
    beforeEach(() => {
        trackStore.set({ ...defaultTrackState, tracks: [TrackDummy.create({ id: 't1', clips: [BASE_CLIP] })] });
        gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
        warpStateStore.set({ states: { c1: structuredClone(BASE_WARP) } });
        automationStore.set({ lanes: [structuredClone(BASE_LANE)] });
    });

    afterEach(() => {
        trackStore.set({ ...defaultTrackState, tracks: [] });
        gainEnvelopeStore.set(defaultGainEnvelopeStoreState);
        warpStateStore.set({ states: {} });
        automationStore.set({ lanes: [] });
    });

    it('returns true when clip, satellites, and clip automation lanes match expected state', () => {
        expect(stripSilenceStateRestorable(makeSnapshots())).toBe(true);
    });

    it('returns false when live clip diverges from expected snapshot', () => {
        trackStore.set({
            ...defaultTrackState,
            tracks: [TrackDummy.create({ id: 't1', clips: [{ ...BASE_CLIP, endBeat: 6 }] })],
        });
        expect(stripSilenceStateRestorable(makeSnapshots())).toBe(false);
    });

    it('returns false when live warp state satellite diverges', () => {
        warpStateStore.set({ states: { c1: { ...BASE_WARP, originalTempo: 140 } } });
        expect(stripSilenceStateRestorable(makeSnapshots())).toBe(false);
    });

    it('returns false when live clip automation lane diverges', () => {
        automationStore.set({ lanes: [{ ...BASE_LANE, enabled: false }] });
        expect(stripSilenceStateRestorable(makeSnapshots())).toBe(false);
    });

    it('returns false when live gain envelope satellite diverges', () => {
        gainEnvelopeStore.set({
            envelopes: {
                c1: {
                    clipId: 'c1',
                    enabled: true,
                    points: [{ id: 'ge-1', beatOffset: 0.5, gainDb: -3 }],
                },
            },
        });
        expect(stripSilenceStateRestorable(makeSnapshots())).toBe(false);
    });
});
