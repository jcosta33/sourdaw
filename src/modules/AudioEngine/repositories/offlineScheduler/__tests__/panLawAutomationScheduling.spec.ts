import { describe, expect, it, vi } from 'vitest';

import { dbToGain, panLawCompensationGain } from '#/utils/audioLevelLaw';

import { type AutomationLane } from '../../../models/AutomationViewTypes';

import { scheduleTrackAutomationFixture } from './scheduleTrackAutomationFixture';

function makeAudioParam() {
    return {
        value: 1,
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
        setTargetAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
    } as unknown as AudioParam;
}

function makeGainNode() {
    return { gain: makeAudioParam() };
}

function makePanNode() {
    return { pan: makeAudioParam() };
}

function makePanSweepLane(): AutomationLane {
    return {
        id: 'lane-pan-sweep',
        trackId: 'track-1',
        parameterId: 'pan',
        parameterName: 'Pan',
        enabled: true,
        minValue: -1,
        maxValue: 1,
        points: [
            { beat: 0, value: -1, curve: 'linear', tension: 0 },
            { beat: 4, value: 1, curve: 'linear', tension: 0 },
        ],
    };
}

describe('panLawAutomationScheduling', () => {
    it('subdivides a pan sweep and schedules center dip on trackPanLawGain under -6 dB', () => {
        const trackGainNode = makeGainNode();
        const trackPanNode = makePanNode();
        const trackPanLawGain = makeGainNode();

        // At 120 BPM, 4 beats = 2.0 seconds, so beat 2 (t = 1.0 s) crosses pan = 0.
        scheduleTrackAutomationFixture({
            trackId: 'track-1',
            trackGainNode,
            trackPanNode,
            trackPanLawGain,
            panLawDb: -6,
            lanes: [makePanSweepLane()],
            durationSeconds: 2,
            changes: [],
            regionStartSeconds: 0,
            defaultTempo: 120,
            deviceEntries: [],
        });

        const setCalls = vi.mocked(trackPanLawGain.gain.setValueAtTime).mock.calls;
        const rampCalls = vi.mocked(trackPanLawGain.gain.linearRampToValueAtTime).mock.calls;

        expect(setCalls[0]).toEqual([1, 0]);
        expect(rampCalls.length).toBeGreaterThan(100);

        const midpointRamp = rampCalls.find(([, time]) => Math.abs(time - 1) < 1e-6);
        expect(midpointRamp).toBeDefined();
        expect(midpointRamp![0]).toBeCloseTo(dbToGain(-3), 10);

        const endRamp = rampCalls.at(-1);
        expect(endRamp).toBeDefined();
        expect(endRamp![1]).toBeCloseTo(2, 6);
        expect(endRamp![0]).toBeCloseTo(1, 10);
    });

    it('subdivides a pan sweep and schedules center boost on trackPanLawGain under 0 dB', () => {
        const trackGainNode = makeGainNode();
        const trackPanNode = makePanNode();
        const trackPanLawGain = makeGainNode();

        scheduleTrackAutomationFixture({
            trackId: 'track-1',
            trackGainNode,
            trackPanNode,
            trackPanLawGain,
            panLawDb: 0,
            lanes: [makePanSweepLane()],
            durationSeconds: 2,
            changes: [],
            regionStartSeconds: 0,
            defaultTempo: 120,
            deviceEntries: [],
        });

        const rampCalls = vi.mocked(trackPanLawGain.gain.linearRampToValueAtTime).mock.calls;
        const midpointRamp = rampCalls.find(([, time]) => Math.abs(time - 1) < 1e-6);
        expect(midpointRamp).toBeDefined();
        expect(midpointRamp![0]).toBeCloseTo(dbToGain(3), 10);

        const quarterRamp = rampCalls.find(([, time]) => Math.abs(time - 0.5) < 1e-6);
        expect(quarterRamp).toBeDefined();
        expect(quarterRamp![0]).toBeCloseTo(panLawCompensationGain(-0.5, 0), 10);
    });

    it('leaves trackPanLawGain unscheduled under the default -3 dB pan law', () => {
        const trackGainNode = makeGainNode();
        const trackPanNode = makePanNode();
        const trackPanLawGain = makeGainNode();

        scheduleTrackAutomationFixture({
            trackId: 'track-1',
            trackGainNode,
            trackPanNode,
            trackPanLawGain,
            panLawDb: -3,
            lanes: [makePanSweepLane()],
            durationSeconds: 2,
            changes: [],
            regionStartSeconds: 0,
            defaultTempo: 120,
            deviceEntries: [],
        });

        expect(trackPanLawGain.gain.setValueAtTime).not.toHaveBeenCalled();
        expect(trackPanLawGain.gain.linearRampToValueAtTime).not.toHaveBeenCalled();
    });

    it('shifts panLawGain event times by compensationDelaySec and seeds t=0', () => {
        const trackGainNode = makeGainNode();
        const trackPanNode = makePanNode();
        const trackPanLawGain = makeGainNode();

        scheduleTrackAutomationFixture({
            trackId: 'track-1',
            trackGainNode,
            trackPanNode,
            trackPanLawGain,
            panLawDb: -6,
            lanes: [
                {
                    id: 'lane-pan-step',
                    trackId: 'track-1',
                    parameterId: 'pan',
                    parameterName: 'Pan',
                    enabled: true,
                    minValue: -1,
                    maxValue: 1,
                    points: [
                        { beat: 0, value: 0, curve: 'step', tension: 0 },
                        { beat: 2, value: 1, curve: 'step', tension: 0 },
                    ],
                },
            ],
            durationSeconds: 2,
            changes: [],
            regionStartSeconds: 0,
            compensationDelaySec: 0.05,
            defaultTempo: 120,
            deviceEntries: [],
        });

        const setCalls = vi.mocked(trackPanLawGain.gain.setValueAtTime).mock.calls;
        expect(setCalls[0]?.[0]).toBeCloseTo(dbToGain(-3), 12);
        expect(setCalls[0]?.[1]).toBe(0);
        expect(setCalls[1]?.[0]).toBeCloseTo(dbToGain(-3), 12);
        expect(setCalls[1]?.[1]).toBeCloseTo(0.05, 12);
        expect(setCalls.at(-1)?.[0]).toBe(1);
        expect(setCalls.at(-1)?.[1]).toBeCloseTo(1.05, 12);
    });
});
