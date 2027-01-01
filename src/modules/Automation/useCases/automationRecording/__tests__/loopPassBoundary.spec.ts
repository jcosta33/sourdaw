import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { type AutomationPoint, type AutomationWritePassComp, createAutomationLane } from '../../../models/Automation';
import { automationStore, type AutomationStoreState } from '../../../stores/automationStore';
import { recordAutomationValue } from '../recordAutomationValue';
import { setAutomationRecordingDependencies } from '../recordingDependencies';
import {
    activeRecording,
    laneBaselines,
    ordinaryGainHistory,
    pendingOrdinaryGainHistory,
    pendingOwners,
    pendingPoints,
    touchActive,
} from '../recordingSessionState';
import { retainedGainWritePasses } from '../retainedGainWritePasses';
import { stopAutomationRecording } from '../stopAutomationRecording';
import { ordinaryGainRecordingWrites, writePassCompBaselines } from '../writePassCompBaselines';

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    commitUndoEntry: vi.fn(),
    executeUserAppAction: vi.fn(),
}));

/**
 * Riding a fader around a loop must leave lap two's curve, not a splice of both
 * laps.
 *
 * All passes accumulated into one `pendingPoints` buffer, so a loop wrap made it
 * non-monotonic in beat: RDP then ran over a polyline that doubles back on
 * itself, and `clearPointsInRange` ran once at stop over the union of both
 * passes. When the two passes happened to sample the same beat grid the later
 * value replaced the earlier one and it looked fine; off-grid — which is the
 * normal case, since pointer samples do not align to the transport — lap one's
 * points survived interleaved with lap two's. Live, Logic, Pro Tools and REAPER
 * all replace the previous pass on lap two.
 */

const zeroLatencyContext = { baseLatency: 0, outputLatency: 0 } as unknown as AudioContext;

function getZeroLatencyContext(): AudioContext {
    return zeroLatencyContext;
}

function getZeroCompensationDelay(): number {
    return 0;
}

const TRACK_ID = 'looped-track';

type RootDoc = {
    automation: AutomationStoreState;
};

const unexpectedNotifications: Array<{ event: string; payload: unknown }> = [];
const recordingUnexpectedNotificationBus: Parameters<typeof setNotificationEventBus>[0] = {
    emit: (event, payload) => {
        unexpectedNotifications.push({ event, payload });
        return Promise.resolve();
    },
    on: () => () => undefined,
};

function linearPoint(beat: number, value: number, id?: string): AutomationPoint {
    return id === undefined
        ? { beat, value, curve: 'linear', tension: 0 }
        : { id, beat, value, curve: 'linear', tension: 0 };
}

function expectCommittedGainPass(): {
    points: AutomationPoint[];
    writePassComp: AutomationWritePassComp;
} {
    flushAutomergeStorageWrites();
    const rawLane = getCrdtDoc<RootDoc>('root')?.automation.lanes[0];
    const storeLane = automationStore.value?.lanes[0];
    expect(rawLane).toBeDefined();
    expect(storeLane).toBeDefined();
    expect(rawLane).toStrictEqual(storeLane);
    const writePassComp = storeLane?.writePassComp;
    expect(writePassComp).toBeDefined();
    if (!storeLane || !writePassComp) {
        throw new Error('Expected committed gain lane with writePassComp');
    }
    return { points: storeLane.points, writePassComp };
}

function seedWriteModeTrack(): void {
    // Local structural literal rather than Arrangement's `TrackDummy`: a spec in
    // this module may not reach across the module boundary for a fixture.
    trackStore.set({
        tracks: [
            {
                id: TRACK_ID,
                name: 'Looped',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                color: '#ff0000',
                clips: [],
                devices: [],
                midiFx: [],
                sends: [],
                frozen: false,
                freezeState: { status: 'unfrozen' },
                parentId: null,
                collapsed: false,
                inputMonitoring: 'auto',
                hidden: false,
                disabled: false,
                height: 80,
                outputId: 'master',
                automationMode: 'write',
                groupId: null,
                soloSafe: false,
                notes: '',
                inputId: null,
                activeAlternativeId: 'alt-1',
                alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    automationStore.set({ lanes: [createAutomationLane(TRACK_ID, 'gain', 'Gain')] });
    flushAutomergeStorageWrites();
}

function recordedPoints(): Array<{ beat: number; value: number }> {
    const lane = automationStore.value?.lanes[0];
    return (lane?.points ?? []).map((point) => ({ beat: point.beat, value: point.value }));
}

/** One pass of samples, `[beat, value]`, played at the transport's own clock. */
function playPass(samples: Array<[number, number]>): void {
    for (const [beat, value] of samples) {
        transportStore.set({ ...transportStore.value!, playheadPosition: beat });
        recordAutomationValue(TRACK_ID, 'gain', value, beat);
    }
}

describe('automation recording across a loop boundary', () => {
    beforeEach(() => {
        activeRecording.clear();
        pendingPoints.clear();
        pendingOwners.clear();
        touchActive.clear();
        laneBaselines.clear();
        writePassCompBaselines.clear();
        ordinaryGainRecordingWrites.clear();
        ordinaryGainHistory.clear();
        pendingOrdinaryGainHistory.clear();
        retainedGainWritePasses.clear();
        unexpectedNotifications.length = 0;
        Container.clear();
        setNotificationEventBus(recordingUnexpectedNotificationBus);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('loop pass boundary');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        setAutomationRecordingDependencies({
            getAudioContext: getZeroLatencyContext,
            getCompensationDelay: getZeroCompensationDelay,
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 0 });
        seedWriteModeTrack();
    });

    afterEach(() => {
        const retainedCount = retainedGainWritePasses.size;
        const notifications = [...unexpectedNotifications];
        try {
            stopAutomationRecording();
        } finally {
            retainedGainWritePasses.clear();
            unexpectedNotifications.length = 0;
            trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
            automationStore.set({ lanes: [] });
            transportStore.set(defaultTransportState);
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
            Container.clear();
        }
        expect(retainedCount).toBe(0);
        expect(notifications).toEqual([]);
    });

    it('replaces the first pass when the playhead wraps, rather than splicing the two', () => {
        // Both laps traverse the same loop, as a loop does. Lap one is a V; lap
        // two is flat at 0.3 with its interior sampled off lap one's grid, so
        // the two cannot silently merge by landing on the same beats — which is
        // what made the damage look intermittent.
        playPass([
            [0, 0.9],
            [1, 0.15],
            [2, 0.9],
        ]);
        playPass([
            [0, 0.3],
            [0.37, 0.3],
            [1.13, 0.3],
            [2, 0.3],
        ]);
        stopAutomationRecording();

        const points = recordedPoints();
        // Lap one's vertex is the tell: 0.15 at beat 1 belongs to a pass the
        // user overwrote, and nothing from lap one may outlive it.
        expect(points.every((point) => point.value === 0.3)).toBe(true);
        expect(points.map((point) => point.beat)).toEqual([0, 2]);

        const { points: fullPoints, writePassComp } = expectCommittedGainPass();
        expect(writePassComp.passes).toHaveLength(2);
        const [firstPass, secondPass] = writePassComp.passes;
        const pass1 = firstPass!.id;
        const pass2 = secondPass!.id;
        expect(pass1.length).toBeGreaterThan(0);
        expect(pass2.length).toBeGreaterThan(0);
        expect(pass1).not.toBe(pass2);

        const lap1Points = [
            linearPoint(0, 0.9, `auto-point-${pass1}-0`),
            linearPoint(1, 0.15, `auto-point-${pass1}-1`),
            linearPoint(2, 0.9, `auto-point-${pass1}-2`),
        ];
        const lap2Points = [
            linearPoint(0, 0.3, `auto-point-${pass2}-0`),
            linearPoint(2, 0.3, `auto-point-${pass2}-1`),
        ];
        expect(fullPoints).toStrictEqual(lap2Points);
        expect(writePassComp).toStrictEqual({
            editId: pass2,
            editPoints: lap2Points,
            passes: [
                { id: pass1, kind: 'recorded', startBeat: 0, endBeat: 2, points: lap1Points },
                { id: pass2, kind: 'recorded', startBeat: 0, endBeat: 2, points: lap2Points },
            ],
            selection: [{ passId: pass2, startBeat: 0, endBeat: 2 }],
        });
    });

    /**
     * Span alignment is incidental; this is the property that holds however the
     * laps line up. One shared buffer made the point stream double back on
     * itself at the wrap, and RDP over a self-intersecting polyline emits points
     * that pair one lap's beat with another lap's value — the lane ends up
     * describing a curve neither pass performed.
     */
    it('leaves the lane strictly ordered in beat, with no value from the abandoned lap', () => {
        playPass([
            [0, 0.9],
            [1, 0.15],
            [2, 0.9],
        ]);
        playPass([
            [0.13, 0.3],
            [1.13, 0.3],
            [2.13, 0.3],
        ]);
        stopAutomationRecording();

        const points = recordedPoints();
        const beats = points.map((point) => point.beat);
        expect(beats).toEqual([...beats].sort((left, right) => left - right));
        expect(new Set(beats).size).toBe(beats.length);
        // Lap one's vertex value cannot appear anywhere: lap two passed over
        // that beat and overwrote it.
        expect(points.some((point) => point.value === 0.15)).toBe(false);

        const { points: fullPoints, writePassComp } = expectCommittedGainPass();
        expect(writePassComp.passes).toHaveLength(3);
        const [firstPass, originalPass, secondPass] = writePassComp.passes;
        const pass1 = firstPass!.id;
        const originalId = originalPass!.id;
        const pass2 = secondPass!.id;
        expect(new Set([pass1, originalId, pass2]).size).toBe(3);
        expect(pass1.length).toBeGreaterThan(0);
        expect(originalId.length).toBeGreaterThan(0);
        expect(pass2.length).toBeGreaterThan(0);

        const lap1Points = [
            linearPoint(0, 0.9, `auto-point-${pass1}-0`),
            linearPoint(1, 0.15, `auto-point-${pass1}-1`),
            linearPoint(2, 0.9, `auto-point-${pass1}-2`),
        ];
        const lap2EditPoints = [
            linearPoint(0.13, 0.3, `auto-point-${pass2}-0`),
            linearPoint(2.13, 0.3, `auto-point-${pass2}-1`),
        ];
        const expectedLanePoints = [lap1Points[0]!, ...lap2EditPoints];
        expect(fullPoints).toStrictEqual(expectedLanePoints);
        expect(writePassComp).toStrictEqual({
            editId: pass2,
            editPoints: lap2EditPoints,
            passes: [
                { id: pass1, kind: 'recorded', startBeat: 0, endBeat: 2, points: lap1Points },
                { id: originalId, kind: 'original', startBeat: 2, endBeat: 2.13, points: lap1Points },
                { id: pass2, kind: 'recorded', startBeat: 0.13, endBeat: 2.13, points: expectedLanePoints },
            ],
            selection: [
                { passId: pass1, startBeat: 0, endBeat: 0.13 },
                { passId: pass2, startBeat: 0.13, endBeat: 2.13 },
            ],
        });
    });

    /**
     * The wrap also re-anchors where the new pass starts, and the pre-existing
     * "lowest beat seen wins" anchor cannot do it: that only ever moves the
     * start earlier. Recording rolled in from before the loop start gives the
     * first pass a head the loop never revisits, and a session that kept lap
     * one's `startBeat` would clear that head on lap two — erasing a stretch
     * the playhead never passed over on the second lap.
     */
    it('leaves the pre-roll head of the first pass alone when the loop wraps behind it', () => {
        // Armed at beat 1, rolling into a loop that runs 2..4.
        playPass([
            [1, 0.6],
            [2, 0.6],
            [3, 0.6],
            [4, 0.6],
        ]);
        // Lap two covers only the loop.
        playPass([
            [2, 0.2],
            [3, 0.2],
            [4, 0.2],
        ]);
        stopAutomationRecording();

        const points = recordedPoints();
        // Beat 1 is outside the loop: lap two never reached it, so lap one's
        // value there is still the truth.
        expect(points.find((point) => point.beat === 1)?.value).toBe(0.6);
        // Inside the loop, lap two won.
        expect(points.filter((point) => point.beat >= 2).every((point) => point.value === 0.2)).toBe(true);

        const { points: fullPoints, writePassComp } = expectCommittedGainPass();
        expect(writePassComp.passes).toHaveLength(2);
        const [firstPass, secondPass] = writePassComp.passes;
        const pass1 = firstPass!.id;
        const pass2 = secondPass!.id;
        expect(pass1.length).toBeGreaterThan(0);
        expect(pass2.length).toBeGreaterThan(0);
        expect(pass1).not.toBe(pass2);

        const lap1Points = [
            linearPoint(1, 0.6, `auto-point-${pass1}-0`),
            linearPoint(4, 0.6, `auto-point-${pass1}-1`),
        ];
        const lap2EditPoints = [
            linearPoint(2, 0.2, `auto-point-${pass2}-0`),
            linearPoint(4, 0.2, `auto-point-${pass2}-1`),
        ];
        const expectedLanePoints = [lap1Points[0]!, ...lap2EditPoints];
        expect(fullPoints).toStrictEqual(expectedLanePoints);
        expect(writePassComp).toStrictEqual({
            editId: pass2,
            editPoints: lap2EditPoints,
            passes: [
                { id: pass1, kind: 'recorded', startBeat: 1, endBeat: 4, points: lap1Points },
                { id: pass2, kind: 'recorded', startBeat: 2, endBeat: 4, points: expectedLanePoints },
            ],
            selection: [
                { passId: pass1, startBeat: 1, endBeat: 2 },
                { passId: pass2, startBeat: 2, endBeat: 4 },
            ],
        });
    });

    it('keeps a single uninterrupted pass intact', () => {
        playPass([
            [0, 0.9],
            [1, 0.15],
            [2, 0.9],
        ]);
        stopAutomationRecording();

        const points = recordedPoints();
        expect(points).toEqual([
            { beat: 0, value: 0.9 },
            { beat: 1, value: 0.15 },
            { beat: 2, value: 0.9 },
        ]);

        const { points: fullPoints, writePassComp } = expectCommittedGainPass();
        expect(writePassComp.passes).toHaveLength(1);
        const pass1 = writePassComp.passes[0]!.id;
        expect(pass1.length).toBeGreaterThan(0);

        const expectedLanePoints = [
            linearPoint(0, 0.9, `auto-point-${pass1}-0`),
            linearPoint(1, 0.15, `auto-point-${pass1}-1`),
            linearPoint(2, 0.9, `auto-point-${pass1}-2`),
        ];
        expect(fullPoints).toStrictEqual(expectedLanePoints);
        expect(writePassComp).toStrictEqual({
            editId: pass1,
            editPoints: expectedLanePoints,
            passes: [{ id: pass1, kind: 'recorded', startBeat: 0, endBeat: 2, points: expectedLanePoints }],
            selection: [{ passId: pass1, startBeat: 0, endBeat: 2 }],
        });
    });
});
