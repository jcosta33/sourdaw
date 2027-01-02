import { beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setAutomationMode } from '#/modules/Arrangement/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { evaluateAutomationCurve } from '#/utils/automationCurve';

import { type AutomationPoint, createAutomationLane } from '../../../models/Automation';
import { automationStore } from '../../../stores/automationStore';
import { createOfflineAutomationEvaluator } from '../../automation/createOfflineAutomationEvaluator';
import { getAutomationValueAtBeat } from '../../automation/getAutomationValueAtBeat';
import { pendingAutoMatch } from '../autoMatchState';
import { captureTouchAutomationRecordingAuthority } from '../captureTouchAutomationRecordingAuthority';
import { makeKey } from '../makeKey';
import { recordAutomationValue } from '../recordAutomationValue';
import { setAutomationRecordingDependencies } from '../recordingDependencies';
import { activeRecording, laneBaselines, pendingOwners, pendingPoints, touchActive } from '../recordingSessionState';
import { releaseTouchAutomation } from '../releaseTouchAutomation';
import { startAutomationRecording } from '../startAutomationRecording';
import { stopAutomationRecording } from '../stopAutomationRecording';

const TRACK_ID = 'touch-return-track';
const LANE_ID = 'touch-return-lane';

/**
 * The issue's lane: a Step (Hold) from the beginning, a step up at bar 3, and
 * an untouched ramp after it. A touch ride ends in bar 1; after its return the
 * lane must draw this same curve again, not a ramp from the last captured
 * value to the bar-3 point.
 */
const baselinePoints: AutomationPoint[] = [
    { beat: 0, value: 0.2, curve: 'step', tension: 0 },
    { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
    { beat: 20, value: 0.3, curve: 'linear', tension: 0 },
];

function seedProject(points: AutomationPoint[] = baselinePoints): void {
    const track = createTrack({ id: TRACK_ID, name: 'Ride', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({ tracks: [{ ...track, automationMode: 'touch' }], selectedTrackId: track.id, ghostClips: [] });

    const lane = createAutomationLane(TRACK_ID, 'gain', 'Gain');
    automationStore.set({
        lanes: [{ ...lane, id: LANE_ID, points: structuredClone(points) }],
    });
    transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 4 });
}

function seedPeerCreatedGainLane(points: AutomationPoint[]): void {
    const lane = createAutomationLane(TRACK_ID, 'gain', 'Gain');
    automationStore.set({ lanes: [{ ...lane, id: LANE_ID, points: structuredClone(points) }] });
}

function storedLanePoints(): AutomationPoint[] {
    return automationStore.value?.lanes.find((lane) => lane.id === LANE_ID)?.points ?? [];
}

function recordShortRide(): void {
    startAutomationRecording();
    recordAutomationValue(TRACK_ID, 'gain', 0.05, 4.25);
    recordAutomationValue(TRACK_ID, 'gain', 0.04, 4.5);
}

function expectPreExistingCurveAfterRide(): void {
    for (const beat of [5, 6, 8, 10, 11.5]) {
        expect(getAutomationValueAtBeat(LANE_ID, beat)).toBeCloseTo(0.2, 10);
    }
    expect(getAutomationValueAtBeat(LANE_ID, 12)).toBeCloseTo(0.8, 10);
    expect(getAutomationValueAtBeat(LANE_ID, 16)).toBeCloseTo(0.55, 10);
    expect(getAutomationValueAtBeat(LANE_ID, 20)).toBeCloseTo(0.3, 10);

    const offline = createOfflineAutomationEvaluator();
    for (const beat of [5, 6, 8, 10, 11.5]) {
        expect(offline(LANE_ID, beat)).toBeCloseTo(0.2, 10);
    }
    expect(offline(LANE_ID, 12)).toBeCloseTo(0.8, 10);
    expect(offline(LANE_ID, 16)).toBeCloseTo(0.55, 10);

    // The untouched points keep their own values and curve fields.
    const points = storedLanePoints();
    expect(points.find((point) => point.beat === 0)).toMatchObject({ value: 0.2, curve: 'step', tension: 0 });
    expect(points.find((point) => point.beat === 12)).toMatchObject({ value: 0.8, curve: 'linear', tension: 0 });
    expect(points.find((point) => point.beat === 20)).toMatchObject({ value: 0.3, curve: 'linear', tension: 0 });
}

describe('a Touch ride returns to the pre-existing lane', () => {
    beforeEach(() => {
        activeRecording.clear();
        pendingPoints.clear();
        pendingOwners.clear();
        touchActive.clear();
        laneBaselines.clear();
        pendingAutoMatch.clear();
        setAutomationRecordingDependencies({
            getAudioContext: () => ({ baseLatency: 0, outputLatency: 0 }) as unknown as AudioContext,
            getMixLatencySeconds: () => 0,
        });
        seedProject();
    });

    it('rejoins the old hold after release instead of ramping to the next old point', () => {
        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.beat === 4.25 && point.value === 0.05)).toBe(true);
        expect(storedLanePoints().some((point) => point.beat === 4.5 && point.value === 0.04)).toBe(true);
        expectPreExistingCurveAfterRide();
    });

    it('rejoins the old curve when the touch gesture is still held at stop', () => {
        recordShortRide();
        stopAutomationRecording(8);

        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.2, 10);
        expectPreExistingCurveAfterRide();
    });

    it('continues the old line through the return', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        for (const [beat, expected] of [
            [5, 0.45],
            [8, 0.6],
            [11.5, 0.775],
        ] as const) {
            expect(getAutomationValueAtBeat(LANE_ID, beat)).toBeCloseTo(expected, 10);
        }
    });

    it('returns along a peer-edited old line instead of the gesture-start snapshot', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.05, 4);

        const state = automationStore.value!;
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.beat === 12 ? { ...point, value: 0.9 } : point)),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.2 + (0.9 - 0.2) * 0.5, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(0.2 + (0.9 - 0.2) * (10 / 12), 10);
        expect(storedLanePoints().find((point) => point.beat === 12)?.value).toBe(0.9);
    });

    it('continues an old bezier segment exactly through the return', () => {
        seedProject([
            {
                beat: 0,
                value: 0.2,
                curve: 'bezier',
                tension: 0,
                cp1: { x: 0.2, y: 0.9 },
                cp2: { x: 0.8, y: 0.1 },
            },
            { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        const sweep = [5, 6, 8, 10, 11.5];
        const beforeRide = sweep.map((beat) => getAutomationValueAtBeat(LANE_ID, beat));

        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        for (const [index, beat] of sweep.entries()) {
            expect(Math.abs(getAutomationValueAtBeat(LANE_ID, beat)! - beforeRide[index]!)).toBeLessThan(5e-6);
        }
    });

    it('returns to the pre-gesture lane after a Touch gesture held across a loop wrap', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 2.5)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 3.9)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 3.95)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.8, 10);
    });

    it('keeps a concurrent tail edit when a loop-held Touch gesture releases', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 9, value: 0.95, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) =>
                lane.id === LANE_ID ? { ...lane, points: [...lane.points, peerPoint] } : lane
            ),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.beat === 9 && point.value === 0.95)).toBe(true);
        expect(storedLanePoints().some((point) => point.beat === 3.9)).toBe(false);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.2, 10);
    });

    it('keeps an id-only concurrent tail edit when a loop-held Touch gesture releases', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.beat === 8 ? { ...point, id: 'peer-8' } : point)),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().find((point) => point.beat === 8)?.id).toBe('peer-8');
        expect(storedLanePoints().some((point) => point.beat === 3.9)).toBe(false);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.2, 10);
    });

    it('captures a fresh baseline after a discarded gesture so committed lap points survive', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        const first = captureTouchAutomationRecordingAuthority(TRACK_ID, 'gain');
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 1, first.owner);
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 7, first.owner);
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 0.1, first.owner);

        expect(storedLanePoints().some((point) => point.beat === 7 && point.value === 0.5)).toBe(true);
        first.discard();

        const second = captureTouchAutomationRecordingAuthority(TRACK_ID, 'gain');
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1.5, second.owner);
        recordAutomationValue(TRACK_ID, 'gain', 0.7, 2, second.owner);
        releaseTouchAutomation(TRACK_ID, 'gain', second.owner);

        const points = storedLanePoints();
        expect(points.some((point) => point.beat === 7 && point.value === 0.5)).toBe(true);
        expect(points.some((point) => point.beat === 2 && point.value === 0.5)).toBe(true);
    });

    it('keeps a concurrent value edit at an old tail point while removing the gesture tail', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.beat === 8 ? { ...point, value: 0.95 } : point)),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(1);
        expect(atEight[0]).toMatchObject({ value: 0.95 });
        expect(storedLanePoints().some((point) => point.beat === 3.9)).toBe(false);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.2, 10);
    });

    it('removes the gesture tail when a peer adds a point at the same beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 3.9, value: 0.3, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return { ...lane, points: [...lane.points, peerPoint] };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atStaleBeat = storedLanePoints().filter((point) => point.beat === 3.9);
        expect(atStaleBeat).toHaveLength(1);
        expect(atStaleBeat[0]).toMatchObject({ beat: 3.9, value: 0.3, curve: 'linear', tension: 0 });
        expect(getAutomationValueAtBeat(LANE_ID, 3.9)).toBeCloseTo(0.3, 10);
        expect(storedLanePoints().some((point) => point.beat === 8 && point.value === 0.8)).toBe(true);
    });

    it('keeps a same-beat peer value edit at a gesture tail point', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) =>
                        point.beat === 3.9 && point.value === 0.8 ? { ...point, value: 0.3 } : point
                    ),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atStaleBeat = storedLanePoints().filter((point) => point.beat === 3.9);
        expect(atStaleBeat).toHaveLength(1);
        expect(atStaleBeat[0]).toMatchObject({ beat: 3.9, value: 0.3 });
        expect(getAutomationValueAtBeat(LANE_ID, 3.9)).toBeCloseTo(0.3, 10);
    });

    it('restores tied baseline slots when a peer adds a point at their beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return { ...lane, points: [...lane.points, peerPoint].sort((left, right) => left.beat - right.beat) };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.beat === 7.99)).toBe(false);
        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(3);
        expect(atEight[0]).toMatchObject({ id: 'base-a', value: 0.5 });
        expect(atEight[1]).toMatchObject({ id: 'base-b', value: 0.9 });
        expect(atEight[2]).toMatchObject({ value: 0.7 });
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.7, 10);
    });

    it('restores a displaced tied baseline slot when a peer edits the surviving point', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.id === 'base-b' ? { ...point, value: 0.95 } : point)),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.beat === 7.99)).toBe(false);
        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(2);
        expect(atEight[0]).toMatchObject({ id: 'base-a', value: 0.5 });
        expect(atEight[1]).toMatchObject({ id: 'base-b', value: 0.95 });
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.95, 10);
    });

    it('keeps a peer value edit to the displaced tied baseline slot', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = {
            beat: 8,
            id: 'base-a',
            value: 0.95,
            curve: 'linear',
            tension: 0,
        };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-b' ? [peerPoint, point] : [point]
                    ),
                };
            }),
        });
        const peerTarget = getAutomationValueAtBeat(LANE_ID, 9);
        expect(peerTarget).not.toBeNull();
        if (peerTarget === null) {
            throw new Error('expected a peer value at beat 9');
        }

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(2);
        expect(atEight[0]).toMatchObject({ id: 'base-a', value: 0.95, curve: 'linear' });
        expect(atEight[1]).toMatchObject({ id: 'base-b', value: 0.9, curve: 'smooth' });
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(peerTarget, 10);
    });

    it('keeps an id-only peer edit to the displaced tied baseline slot', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = {
            beat: 8,
            id: 'peer-a',
            value: 0.5,
            curve: 'linear',
            tension: 0,
        };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-b' ? [peerPoint, point] : [point]
                    ),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(2);
        expect(atEight[0]).toMatchObject({ id: 'peer-a', value: 0.5, curve: 'linear' });
        expect(atEight[1]).toMatchObject({ id: 'base-b', value: 0.9, curve: 'smooth' });
    });

    it('keeps a peer move of the displaced tied baseline slot', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = {
            beat: 9,
            id: 'base-a',
            value: 0.95,
            curve: 'linear',
            tension: 0,
        };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return { ...lane, points: [...lane.points, peerPoint] };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(1);
        expect(atEight[0]).toMatchObject({ id: 'base-b', value: 0.9, curve: 'smooth' });
        const atNine = storedLanePoints().filter((point) => point.beat === 9);
        expect(atNine).toHaveLength(1);
        expect(atNine[0]).toMatchObject({ id: 'base-a', value: 0.95, curve: 'linear' });
    });

    it('keeps a peer move of the displaced tied baseline slot before the return', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = {
            beat: 0.5,
            id: 'base-a',
            value: 0.95,
            curve: 'linear',
            tension: 0,
        };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: [...lane.points, peerPoint].sort((left, right) => left.beat - right.beat),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const moved = storedLanePoints().filter((point) => point.id === 'base-a');
        expect(moved).toHaveLength(1);
        expect(moved[0]).toMatchObject({ beat: 0.5, value: 0.95 });
        expect(storedLanePoints().some((point) => point.beat === 8 && point.id === 'base-a')).toBe(false);
        const peerLineAtSix = 0.95 + (0.1 - 0.95) * ((6 - 0.5) / (12 - 0.5));
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(peerLineAtSix, 10);
    });

    it('keeps a peer move into the release beat instead of restoring its stale baseline slot', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.5);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = {
            beat: 0.5,
            id: 'base-a',
            value: 0.95,
            curve: 'linear',
            tension: 0,
        };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: [...lane.points, peerPoint].sort((left, right) => left.beat - right.beat),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const moved = storedLanePoints().filter((point) => point.id === 'base-a');
        expect(moved).toHaveLength(1);
        expect(moved[0]).toMatchObject({ beat: 0.5, value: 0.95 });
        expect(storedLanePoints().some((point) => point.beat === 8 && point.id === 'base-a')).toBe(false);
    });

    it('preserves a peer point inserted between tied baseline points', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-a' ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });
        const peerTarget = getAutomationValueAtBeat(LANE_ID, 9);
        expect(peerTarget).not.toBeNull();
        if (peerTarget === null) {
            throw new Error('expected a peer value at beat 9');
        }

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: 'base-a', value: 0.5 },
            { id: undefined, value: 0.7 },
            { id: 'base-b', value: 0.9 },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(peerTarget, 10);
    });

    it('restores a displaced tied slot ahead of a peer point inserted before its successor', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-b' ? [peerPoint, point] : [point]
                    ),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: 'base-a', value: 0.5 },
            { id: undefined, value: 0.7 },
            { id: 'base-b', value: 0.9 },
        ]);
        const survivor = atEight.find((point) => point.id === 'base-b')!;
        const nextPoint = storedLanePoints().find((point) => point.beat === 12)!;
        const expectedPlayback = evaluateAutomationCurve({
            firstPoint: survivor,
            secondPoint: nextPoint,
            previousPoint: atEight[1]!,
            beat: 9,
        });
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(expectedPlayback, 10);
    });

    it('keeps an id-less peer value edit at a displaced baseline beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.95, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: [...lane.points, peerPoint].sort((left, right) => left.beat - right.beat),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight).toHaveLength(1);
        expect(atEight[0]).toMatchObject({ value: 0.95, curve: 'linear' });
    });

    it('keeps an id-less peer move of a displaced baseline point', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 9, value: 0.5, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: [...lane.points, peerPoint].sort((left, right) => left.beat - right.beat),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.beat === 8)).toBe(false);
        const atNine = storedLanePoints().filter((point) => point.beat === 9);
        expect(atNine).toHaveLength(1);
        expect(atNine[0]).toMatchObject({ value: 0.5, curve: 'linear' });
    });

    it('restores the old boundary point before an effective smooth peer at the insertion beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 4);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 4, value: 0.6, curve: 'smooth', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 4 && point.value === 0.4 ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.map((point) => ({ value: point.value, curve: point.curve }))).toEqual([
            { value: 0.5, curve: 'linear' },
            { value: 0.4, curve: 'linear' },
            { value: 0.6, curve: 'smooth' },
        ]);
        const atEight = storedLanePoints().find((point) => point.beat === 8);
        expect(atEight).toBeDefined();
        const peerValue = evaluateAutomationCurve({
            firstPoint: atFour[2]!,
            secondPoint: atEight!,
            previousPoint: atFour[1]!,
            beat: 5,
        });
        expect(getAutomationValueAtBeat(LANE_ID, 5)).toBeCloseTo(peerValue, 10);
    });

    it('returns to a final smooth point after the gesture releases beyond it', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'smooth', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 5);

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.8, 10);
    });

    it('restores a final smooth point when the gesture releases exactly on it', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'smooth', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 4);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.at(-1)).toMatchObject({ beat: 4, value: 0.8, curve: 'smooth' });
        expect(getAutomationValueAtBeat(LANE_ID, 5)).toBeCloseTo(0.8, 10);
    });

    it('retains the terminal smooth old point and declines the return when a peer follows it', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'smooth', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 4);

        const state = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.5, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: state.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return { ...lane, points: [...lane.points, peerPoint] };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.map((point) => ({ value: point.value, curve: point.curve }))).toEqual([
            { value: 0.8, curve: 'smooth' },
            { value: 0.1, curve: 'linear' },
        ]);
        expect(atFour.filter((point) => point.value === 0.8 && point.curve === 'smooth')).toHaveLength(1);
        expect(storedLanePoints().some((point) => point.beat === 8 && point.value === 0.5)).toBe(true);
        expect(getAutomationValueAtBeat(LANE_ID, 5)).toBeCloseTo(0.2, 10);
    });

    it('restores a loop-held Touch after the track switches to Read before stop', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === TRACK_ID ? { ...track, automationMode: 'read' as const } : track
            ),
        });
        stopAutomationRecording();

        expect(getAutomationValueAtBeat(LANE_ID, 2.5)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 3.9)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.8, 10);
    });

    it('finalizes a loop-held Touch when the track leaves Touch for Read', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 3.9);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        setAutomationMode(TRACK_ID, 'read');

        expect(trackStore.value?.tracks.find((track) => track.id === TRACK_ID)?.automationMode).toBe('read');
        expect(getAutomationValueAtBeat(LANE_ID, 2.5)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 3.9)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.8, 10);
    });

    it('captures a Touch gesture begun after Latch and returns to the old lane', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        const state = trackStore.value!;
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === TRACK_ID ? { ...track, automationMode: 'latch' as const } : track
            ),
        });
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.4, 1);
        setAutomationMode(TRACK_ID, 'touch');
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 2.5)).toBeCloseTo(0.2, 10);
    });

    it('does not finalize a live Touch gesture when finalization is deferred to a preview', () => {
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.05, 4.25);
        recordAutomationValue(TRACK_ID, 'gain', 0.04, 4.5);

        setAutomationMode(TRACK_ID, 'read', { deferTouchFinalization: true });

        const key = makeKey(TRACK_ID, 'gain');
        expect(activeRecording.get(key)?.touchGesture).toBe(true);
        expect(pendingPoints.get(key)?.length).toBeGreaterThan(0);
        expect(storedLanePoints().some((point) => point.beat === 4.5)).toBe(false);
    });

    it('does not let a sampled spline overshoot raise a legacy gain lane ceiling', () => {
        seedProject([
            {
                beat: 0,
                value: 0.9,
                curve: 'bezier',
                tension: 0,
                cp1: { x: 0.2, y: 1.5 },
                cp2: { x: 0.8, y: 1.5 },
            },
            { beat: 12, value: 0.9, curve: 'linear', tension: 0 },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 4.5)).toBeCloseTo(1, 10);

        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 4.5)).toBeLessThanOrEqual(1);
        expect(getAutomationValueAtBeat(LANE_ID, 4.5)).toBeCloseTo(0.04, 10);
        expect(storedLanePoints().some((point) => point.beat === 4.5 && point.value > 1)).toBe(false);
    });

    it('keeps a legacy gain lane return that does not raise its existing ceiling', () => {
        seedProject([
            { beat: 0, value: 1.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 1.5, curve: 'linear', tension: 0 },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(1.5, 10);

        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(1.5, 10);
    });

    it('restores the final old point shape when the gesture ends exactly on it', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            {
                beat: 4,
                value: 0.8,
                curve: 'bezier',
                tension: 0.3,
                cp1: { x: 0.2, y: 0.9 },
                cp2: { x: 0.8, y: 0.1 },
            },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.05, 4);
        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEnd = storedLanePoints().filter((point) => point.beat === 4);
        expect(atEnd.at(-1)).toMatchObject({
            beat: 4,
            value: 0.8,
            curve: 'bezier',
            tension: 0.3,
            cp1: { x: 0.2, y: 0.9 },
            cp2: { x: 0.8, y: 0.1 },
        });
    });

    it('keeps an untouched old point just beyond a release inside the merge window', () => {
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.05, 11.99);
        releaseTouchAutomation(TRACK_ID, 'gain');

        const atTwelve = storedLanePoints().filter((point) => point.beat === 12);
        expect(atTwelve).toHaveLength(1);
        expect(atTwelve[0]).toMatchObject({ beat: 12, value: 0.8, curve: 'linear', tension: 0 });
        expect(getAutomationValueAtBeat(LANE_ID, 11.995)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 12)).toBeCloseTo(0.8, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 16)).toBeCloseTo(0.55, 10);
    });

    it('does not raise a held legacy gain lane ceiling from the lane tail', () => {
        seedProject([
            { beat: 0, value: 1.5, curve: 'linear', tension: 0 },
            { beat: 4, value: 1.5, curve: 'linear', tension: 0 },
        ]);

        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.04, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeLessThanOrEqual(1);
        expect(storedLanePoints().some((point) => point.beat === 4.5 && point.value > 1)).toBe(false);
    });

    it('keeps a loop-held legacy return that does not raise the restored tail ceiling', () => {
        seedProject([
            { beat: 0, value: 1.4, curve: 'linear', tension: 0 },
            { beat: 8, value: 1.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 1, 7);
        recordAutomationValue(TRACK_ID, 'gain', 1, 0.5);
        recordAutomationValue(TRACK_ID, 'gain', 1, 4);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(1.7, 10);
    });

    it('refuses a loop-held legacy return that would raise the restored tail ceiling', () => {
        seedProject([
            { beat: 0, value: 1.6, curve: 'step', tension: 0 },
            { beat: 8, value: 1.2, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 1.8, 7);
        recordAutomationValue(TRACK_ID, 'gain', 1, 0.5);
        recordAutomationValue(TRACK_ID, 'gain', 1, 4);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(1.1, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeLessThanOrEqual(1.2);
    });

    it('declines a legacy gain bezier return that would lower the old segment bound', () => {
        seedProject([
            {
                beat: 0,
                value: 1.2,
                curve: 'bezier',
                tension: 0,
                cp1: { x: 0.33, y: 0.4 },
                cp2: { x: 0.66, y: 2.0 },
            },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        const before = getAutomationValueAtBeat(LANE_ID, 6.78);
        expect(before).toBeGreaterThan(1.05);

        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 1.3);
        recordAutomationValue(TRACK_ID, 'gain', 0.5, 1.56);
        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEnd = storedLanePoints().filter((point) => point.beat === 1.56);
        expect(atEnd).toHaveLength(1);
        expect(atEnd[0]).toMatchObject({ beat: 1.56, value: 0.5 });
        expect(getAutomationValueAtBeat(LANE_ID, 6.78)).toBeCloseTo(0.3, 10);
    });

    it('returns to a linear old segment ending at a final smooth point', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.8, curve: 'smooth', tension: 0.2 },
        ]);

        recordShortRide();
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.65, 10);
    });

    it('judges a preceding smooth segment beside the recorded sample after it', () => {
        seedProject([
            { beat: 0, value: 0.4, curve: 'smooth', tension: 0.2 },
            { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 8, value: 1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 6);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 7)).toBeCloseTo(0.85, 10);
    });

    it('declines a post-merge smooth return whose recorded sample would change its input', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.4, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.4, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 6);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().filter((point) => point.beat === 6)).toHaveLength(1);
        expect(getAutomationValueAtBeat(LANE_ID, 7)).toBeCloseTo(0.65, 10);
    });

    it('allows a return before tied smooth points whose curve is shadowed', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.4, curve: 'smooth', tension: 0.2 },
            { beat: 8, value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.5, curve: 'linear', tension: 0 },
        ]);

        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 4);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 6)).toBeCloseTo(0.35, 10);
        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.some((point) => Math.abs(point.value - 0.3) < 1e-10 && point.curve === 'linear')).toBe(true);
    });

    it('allows a post-merge preceding smooth segment whose next neighbour keeps its value', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.4, curve: 'smooth', tension: 0.2 },
            { beat: 6, value: 1, curve: 'linear', tension: 0 },
            { beat: 8, value: 1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 6);
        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(getAutomationValueAtBeat(LANE_ID, 7)).toBeCloseTo(1, 10);
        expect(
            storedLanePoints()
                .filter((point) => point.beat === 6)
                .map((point) => point.value)
        ).toEqual([0.9, 1]);
    });

    it('restores the old boundary point after a recorded sample beside a preceding smooth segment', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.4, curve: 'smooth', tension: 0.2 },
            { beat: 6, value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, value: 1, curve: 'linear', tension: 0 },
        ]);

        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 6);
        releaseTouchAutomation(TRACK_ID, 'gain');

        const atSix = storedLanePoints().filter((point) => point.beat === 6);
        expect(atSix.map((point) => point.value)).toEqual([0.9, 0.5]);
        expect(getAutomationValueAtBeat(LANE_ID, 7)).toBeCloseTo(0.75, 10);
    });

    it('allows a post-merge following smooth segment whose input keeps its value', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.4, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.4, curve: 'smooth', tension: 0.2 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);

        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.4, 6);
        releaseTouchAutomation(TRACK_ID, 'gain');

        const atSix = storedLanePoints().filter((point) => point.beat === 6);
        expect(atSix).toHaveLength(2);
        expect(atSix.at(-1)).toMatchObject({ beat: 6, value: 0.4, curve: 'linear', tension: 0 });
    });

    it('does not resurrect a peer-deleted old point when a loop-held Touch releases', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'old-8', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 1);

        const deletedState = automationStore.value!;
        automationStore.set({
            lanes: deletedState.lanes.map((lane) =>
                lane.id === LANE_ID ? { ...lane, points: lane.points.filter((point) => point.id !== 'old-8') } : lane
            ),
        });
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 7.99);
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.9, 2);

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(storedLanePoints().some((point) => point.id === 'old-8')).toBe(false);
        expect(storedLanePoints().some((point) => point.beat === 8)).toBe(false);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(0.2, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 12)).toBeCloseTo(0.8, 10);
    });

    it('restores every tied baseline point at the release beat without changing smooth playback', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        const beforeRelease = getAutomationValueAtBeat(LANE_ID, 10);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value, curve: point.curve }))).toEqual([
            { id: undefined, value: 0.8, curve: 'linear' },
            { id: 'base-a', value: 0.5, curve: 'linear' },
            { id: 'base-b', value: 0.9, curve: 'smooth' },
        ]);
        expect(atEight.filter((point) => point.id === 'base-b')).toHaveLength(1);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(beforeRelease!, 10);
    });

    it('restores tied smooth points at the release beat with their smooth predecessor', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'smooth', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        const beforeRelease = getAutomationValueAtBeat(LANE_ID, 10);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value, curve: point.curve }))).toEqual([
            { id: undefined, value: 0.8, curve: 'linear' },
            { id: 'base-a', value: 0.5, curve: 'smooth' },
            { id: 'base-b', value: 0.9, curve: 'smooth' },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(beforeRelease!, 10);
    });

    it('restores tied old points in baseline order when a gesture carrier moves past a surviving tie', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8.04);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        expect(
            storedLanePoints()
                .filter((point) => point.beat === 8)
                .map((point) => point.id)
        ).toEqual(['base-b']);
        expect(storedLanePoints().some((point) => point.beat === 8.04 && point.value === 0.8)).toBe(true);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: undefined, value: 0.8 },
            { id: 'base-a', value: 0.5 },
            { id: 'base-b', value: 0.9 },
        ]);
        expect(storedLanePoints().some((point) => point.beat === 8.04)).toBe(false);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.9, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(0.5, 10);
    });

    it('keeps a peer-only tied point after surviving old ties at the release beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8.04);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        const peerState = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-b' ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });
        expect(
            storedLanePoints()
                .filter((point) => point.beat === 8)
                .map((point) => point.id)
        ).toEqual(['base-b', undefined]);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value, curve: point.curve }))).toEqual([
            { id: undefined, value: 0.8, curve: 'linear' },
            { id: 'base-a', value: 0.5, curve: 'linear' },
            { id: 'base-b', value: 0.9, curve: 'linear' },
            { id: undefined, value: 0.7, curve: 'linear' },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.7, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(0.4, 10);
    });

    it('keeps a peer-only tied point after surviving old ties in the tail', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8.04);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.1);
        const peerState = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-b' ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });
        expect(
            storedLanePoints()
                .filter((point) => point.beat === 8)
                .map((point) => point.id)
        ).toEqual(['base-b', undefined]);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.5);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: 'base-a', value: 0.5 },
            { id: 'base-b', value: 0.9 },
            { id: undefined, value: 0.7 },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 8)).toBeCloseTo(0.7, 10);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(0.4, 10);
    });

    it('keeps a peer edit to a tied boundary predecessor', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        const peerState = automationStore.value!;
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.id === 'base-a' ? { ...point, value: 0.55 } : point)),
                };
            }),
        });
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: undefined, value: 0.8 },
            { id: 'base-a', value: 0.55 },
            { id: 'base-b', value: 0.9 },
        ]);
        const smoothPoint = atEight.find((point) => point.id === 'base-b')!;
        const nextPoint = storedLanePoints().find((point) => point.beat === 12)!;
        const expected = evaluateAutomationCurve({
            firstPoint: smoothPoint,
            secondPoint: nextPoint,
            previousPoint: atEight[1]!,
            beat: 10,
        });
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(expected, 10);
    });

    it('preserves a peer point inserted between tied boundary points', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        const peerState = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 8, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 8 && point.id === 'base-a' ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => ({ id: point.id, value: point.value }))).toEqual([
            { id: undefined, value: 0.8 },
            { id: 'base-a', value: 0.5 },
            { id: undefined, value: 0.7 },
            { id: 'base-b', value: 0.9 },
        ]);
        const smoothPoint = atEight.find((point) => point.id === 'base-b')!;
        const nextPoint = storedLanePoints().find((point) => point.beat === 12)!;
        const expected = evaluateAutomationCurve({
            firstPoint: smoothPoint,
            secondPoint: nextPoint,
            previousPoint: atEight[2]!,
            beat: 10,
        });
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(expected, 10);
    });

    it('keeps tied boundary points intact when the release falls before them', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        const beforeRelease = getAutomationValueAtBeat(LANE_ID, 10);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 7.5);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => point.id)).toEqual(['base-a', 'base-b']);
        expect(getAutomationValueAtBeat(LANE_ID, 10)).toBeCloseTo(beforeRelease!, 10);
    });

    it('keeps tied boundary points intact when the release falls after them', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'base-a', value: 0.5, curve: 'linear', tension: 0 },
            { beat: 8, id: 'base-b', value: 0.9, curve: 'smooth', tension: 0 },
            { beat: 12, value: 0.1, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 9);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atEight = storedLanePoints().filter((point) => point.beat === 8);
        expect(atEight.map((point) => point.id)).toEqual(['base-a', 'base-b']);
    });

    it('retains a smooth old boundary point whose predecessor is earlier and declines the return', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'smooth', tension: 0 },
            { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 4);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.map((point) => ({ value: point.value, curve: point.curve }))).toEqual([
            { value: 0.8, curve: 'smooth' },
            { value: 0.1, curve: 'linear' },
        ]);
        expect(atFour.filter((point) => point.value === 0.8 && point.curve === 'smooth')).toHaveLength(1);
        expect(storedLanePoints().filter((point) => point.value === 0.8 && point.curve === 'smooth')).toHaveLength(1);
        expect(getAutomationValueAtBeat(LANE_ID, 5)).toBeCloseTo(0.2, 10);
    });

    it('retains a smooth old boundary point when a peer inserts at the return beat', () => {
        seedProject([
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 4, value: 0.8, curve: 'smooth', tension: 0 },
            { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
        ]);
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.1, 4);
        const peerState = automationStore.value!;
        const peerPoint: AutomationPoint = { beat: 4, value: 0.7, curve: 'linear', tension: 0 };
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.flatMap((point) =>
                        point.beat === 4 && point.value === 0.8 ? [point, peerPoint] : [point]
                    ),
                };
            }),
        });

        releaseTouchAutomation(TRACK_ID, 'gain');

        const atFour = storedLanePoints().filter((point) => point.beat === 4);
        expect(atFour.map((point) => ({ value: point.value, curve: point.curve }))).toEqual([
            { value: 0.1, curve: 'linear' },
            { value: 0.8, curve: 'smooth' },
            { value: 0.7, curve: 'linear' },
        ]);
        expect(atFour.filter((point) => point.value === 0.8 && point.curve === 'smooth')).toHaveLength(1);
        expect(getAutomationValueAtBeat(LANE_ID, 5)).toBeCloseTo(0.65, 10);
    });

    it('protects a peer-created lane when Touch starts before that lane exists', () => {
        automationStore.set({ lanes: [] });
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8.04);
        seedPeerCreatedGainLane([
            { beat: 0, id: 'peer-start', value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'peer-eight', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, id: 'peer-end', value: 0.1, curve: 'linear', tension: 0 },
        ]);
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(0.7, 10);

        releaseTouchAutomation(TRACK_ID, 'gain');

        const points = storedLanePoints();
        const peerEight = points.filter((point) => point.id === 'peer-eight');
        expect(peerEight).toHaveLength(1);
        expect(peerEight[0]).toMatchObject({ beat: 8, value: 0.9, curve: 'linear' });
        expect(points.filter((point) => point.id === 'peer-start')).toHaveLength(1);
        expect(points.filter((point) => point.id === 'peer-end')).toHaveLength(1);
        expect(points.some((point) => point.beat === 8.04 && point.value === 0.8)).toBe(true);
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(0.7, 10);
    });

    it('lazily captures a peer lane once across Touch wraps and keeps later peer edits protected', () => {
        automationStore.set({ lanes: [] });
        startAutomationRecording();
        const key = makeKey(TRACK_ID, 'gain');

        recordAutomationValue(TRACK_ID, 'gain', 0.8, 8.04);
        expect(activeRecording.get(key)?.touchGesture).toBe(true);
        expect(activeRecording.get(key)?.gestureBaseline).toBeUndefined();

        seedPeerCreatedGainLane([
            { beat: 0, id: 'peer-start', value: 0.2, curve: 'step', tension: 0 },
            { beat: 8, id: 'peer-eight', value: 0.9, curve: 'linear', tension: 0 },
            { beat: 12, id: 'peer-end', value: 0.1, curve: 'linear', tension: 0 },
        ]);
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 1);

        expect(
            activeRecording.get(key)?.gestureBaseline?.map((point) => ({ beat: point.beat, value: point.value }))
        ).toEqual([
            { beat: 0, value: 0.2 },
            { beat: 8, value: 0.9 },
            { beat: 12, value: 0.1 },
        ]);
        let points = storedLanePoints();
        let peerEight = points.filter((point) => point.id === 'peer-eight');
        expect(peerEight).toHaveLength(1);
        expect(peerEight[0]).toMatchObject({ beat: 8, value: 0.9, curve: 'linear' });
        expect(points.some((point) => point.beat === 8.04 && point.value === 0.8)).toBe(true);

        const peerState = automationStore.value;
        expect(peerState).not.toBeNull();
        if (peerState === null) {
            throw new Error('automation store is unavailable');
        }
        automationStore.set({
            lanes: peerState.lanes.map((lane) => {
                if (lane.id !== LANE_ID) {
                    return lane;
                }
                return {
                    ...lane,
                    points: lane.points.map((point) => (point.id === 'peer-eight' ? { ...point, value: 0.95 } : point)),
                };
            }),
        });

        recordAutomationValue(TRACK_ID, 'gain', 0.8, 0.5);

        expect(activeRecording.get(key)?.gestureBaseline?.map((point) => point.value)).toEqual([0.2, 0.9, 0.1]);
        points = storedLanePoints();
        peerEight = points.filter((point) => point.id === 'peer-eight');
        expect(peerEight).toHaveLength(1);
        expect(peerEight[0]).toMatchObject({ beat: 8, value: 0.95, curve: 'linear' });
        expect(points.some((point) => point.beat === 8.04 && point.value === 0.8)).toBe(true);

        releaseTouchAutomation(TRACK_ID, 'gain');

        points = storedLanePoints();
        peerEight = points.filter((point) => point.id === 'peer-eight');
        expect(peerEight).toHaveLength(1);
        expect(peerEight[0]).toMatchObject({ beat: 8, value: 0.95, curve: 'linear' });
        expect(points.filter((point) => point.id === 'peer-start')).toHaveLength(1);
        expect(points.filter((point) => point.id === 'peer-end')).toHaveLength(1);
        expect(getAutomationValueAtBeat(LANE_ID, 9)).toBeCloseTo(0.7375, 10);
    });

    it('writes nothing when Touch releases while its lane still does not exist', () => {
        automationStore.set({ lanes: [] });
        startAutomationRecording();
        recordAutomationValue(TRACK_ID, 'gain', 0.8, 2);
        const key = makeKey(TRACK_ID, 'gain');
        const pending = pendingPoints.get(key) ?? [];
        expect(pending).toHaveLength(1);
        const pendingBeforeRelease = structuredClone(pending);

        releaseTouchAutomation(TRACK_ID, 'gain');

        expect(automationStore.value?.lanes).toEqual([]);
        expect(pendingPoints.get(key)).toEqual(pendingBeforeRelease);
    });
});
