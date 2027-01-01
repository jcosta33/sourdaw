import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleRestoreAutomationLanePoints } from '../../../handlers/automation/handleRestoreAutomationLanePoints';
import { type AutomationPoint } from '../../../models/Automation';
import { commitRecordedPass } from '../commitRecordedPass';
import { stopAutomationRecording } from '../stopAutomationRecording';

type TestTrack = {
    id: string;
    kind: 'audio';
    automationMode: 'read' | 'write' | 'touch' | 'latch';
};

type TestLane = {
    id: string;
    trackId: string;
    parameterId: string;
    points: AutomationPoint[];
};

type UndoEntry = ReturnType<typeof import('#/modules/Command/useCases').createUndoEntry>;

const {
    activeRecording,
    pendingPoints,
    pendingOwners,
    touchActive,
    laneBaselines,
    ordinaryGainHistory,
    pendingOrdinaryGainHistory,
    findLaneId,
    clearPointsInRange,
    flushPendingPoints,
    trackSnapshot,
    automationSnapshot,
    undoEntries,
} = vi.hoisted(() => {
    const activeRecording = new Map<string, import('../recordingSessionState').RecordingSession>();
    const pendingPoints = new Map<string, import('../../../models/Automation').AutomationPoint[]>();
    const pendingOwners = new Map<string, Array<symbol | undefined>>();
    const touchActive = new Set<string>();
    const laneBaselines = new Map<string, import('../../../models/Automation').AutomationPoint[]>();
    const ordinaryGainHistory = new Map<
        string,
        import('../../../models/AutomationRecordingHistory').OrdinaryGainRecordingSegment
    >();
    const pendingOrdinaryGainHistory = new Map<
        string,
        readonly import('../../../models/AutomationRecordingHistory').OrdinaryGainRecordingSegment[]
    >();
    const trackSnapshot: { value: { tracks: TestTrack[] } | null } = { value: null };
    const automationSnapshot: { value: { lanes: TestLane[] } | null } = { value: null };
    const undoEntries: UndoEntry[] = [];
    return {
        activeRecording,
        pendingPoints,
        pendingOwners,
        touchActive,
        laneBaselines,
        ordinaryGainHistory,
        pendingOrdinaryGainHistory,
        findLaneId: vi.fn(() => null as string | null),
        clearPointsInRange: vi.fn(),
        flushPendingPoints: vi.fn(),
        trackSnapshot,
        automationSnapshot,
        undoEntries,
    };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            get value() {
                return trackSnapshot.value;
            },
        },
    };
});

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
        commitUndoEntry: (entry: UndoEntry) => {
            undoEntries.push(entry);
        },
    };
});

vi.mock('../../../stores/automationStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/automationStore')>()),
    automationStore: {
        get value() {
            return automationSnapshot.value;
        },
        set(value: { lanes: TestLane[] } | null) {
            automationSnapshot.value = value;
        },
    },
}));

vi.mock('../recordingSessionState', () => ({
    activeRecording,
    pendingPoints,
    pendingOwners,
    touchActive,
    laneBaselines,
    ordinaryGainHistory,
    pendingOrdinaryGainHistory,
}));

vi.mock('../findLaneId', () => ({
    findLaneId,
}));

vi.mock('../clearPointsInRange', () => ({
    clearPointsInRange,
}));

vi.mock('../flushPendingPoints', () => ({
    flushPendingPoints,
}));

vi.mock('../publishGainWritePass', () => ({
    publishGainWritePass: (before: TestLane, after: TestLane) => {
        const state = automationSnapshot.value;
        if (!state) {
            throw new Error('Expected the recorder persistence fixture.');
        }
        automationSnapshot.value = {
            lanes: state.lanes.map((lane) => (lane.id === before.id ? after : lane)),
        };
        return {
            status: 'published',
            pin: { rootIdentity: 'recording-fixture', laneId: before.id, laneObjectId: before.id },
        };
    },
}));

function setTracks(tracks: TestTrack[]): void {
    trackSnapshot.value = { tracks };
}

function replayInverse(entry: UndoEntry): void {
    if (entry.inverseAction?.type !== 'restoreAutomationLanePoints') {
        throw new Error('Expected recorded points inverse');
    }
    expect(handleRestoreAutomationLanePoints.execute(entry.inverseAction)).toEqual({ status: 'written' });
}

describe('stopAutomationRecording', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        activeRecording.clear();
        pendingPoints.clear();
        pendingOwners.clear();
        touchActive.clear();
        laneBaselines.clear();
        ordinaryGainHistory.clear();
        pendingOrdinaryGainHistory.clear();
        findLaneId.mockReturnValue(null);
        automationSnapshot.value = null;
        undoEntries.length = 0;
        setTracks([]);
    });

    it('handles an empty track snapshot', () => {
        stopAutomationRecording();

        expect(flushPendingPoints).not.toHaveBeenCalled();
    });

    it('retains the original gain curve and repeated overlapping Write passes', () => {
        const original: AutomationPoint[] = [
            { beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            { beat: 12, value: 0.8, curve: 'linear', tension: 0 },
        ];
        const lane = {
            id: 'gain-lane',
            trackId: 't1',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: original,
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        automationSnapshot.value = { lanes: [lane] };
        findLaneId.mockReturnValue(lane.id);
        setTracks([{ id: 't1', kind: 'audio', automationMode: 'write' }]);

        const record = (value: number): void => {
            activeRecording.set('t1::gain', {
                passMode: 'write',
                parameterId: 'gain',
                trackId: 't1',
                startBeat: 2,
                lastValue: value,
            });
            pendingPoints.set('t1::gain', [
                { beat: 2, value, curve: 'linear', tension: 0 },
                { beat: 8, value, curve: 'linear', tension: 0 },
            ]);
            stopAutomationRecording();
        };

        record(0.4);
        record(0.7);
        record(0.7);

        expect(automationSnapshot.value?.lanes[0]).toMatchObject({
            writePassComp: {
                passes: [
                    { kind: 'original', points: original },
                    { kind: 'recorded', startBeat: 2, endBeat: 8 },
                    { kind: 'recorded', startBeat: 2, endBeat: 8 },
                    { kind: 'recorded', startBeat: 2, endBeat: 8 },
                ],
                selection: [{ startBeat: 2, endBeat: 8 }],
            },
        });
        expect(undoEntries).toHaveLength(3);
    });

    it('starts the compound inverse after a peer changes the lane between local passes', () => {
        const lane = {
            id: 'gain-lane',
            trackId: 't1',
            parameterId: 'gain',
            parameterName: 'Gain',
            points: [0, 12].map((beat): AutomationPoint => ({ beat, value: 0.2, curve: 'linear', tension: 0 })),
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        };
        automationSnapshot.value = { lanes: [lane] };
        findLaneId.mockReturnValue(lane.id);
        setTracks([{ id: 't1', kind: 'audio', automationMode: 'write' }]);
        const session = {
            passMode: 'write' as const,
            parameterId: 'gain',
            trackId: 't1',
            startBeat: 2,
            lastValue: 0.4,
        };
        activeRecording.set('t1::gain', session);
        const firstPoints: AutomationPoint[] = [2, 8].map((beat) => ({
            beat,
            value: 0.4,
            curve: 'linear',
            tension: 0,
        }));
        pendingPoints.set('t1::gain', firstPoints);
        commitRecordedPass('t1::gain', 'write', null);
        const recorded = automationSnapshot.value?.lanes[0];
        if (!recorded || !('writePassComp' in recorded)) {
            throw new Error('Expected the first recorded pass.');
        }
        const peerPoints: AutomationPoint[] = [2, 8].map((beat) => ({
            beat,
            value: 0.6,
            curve: 'linear',
            tension: 0,
        }));
        const peer = { ...recorded, points: peerPoints };
        automationSnapshot.value = { lanes: [peer] };
        session.lastValue = 0.8;
        const nextPoints: AutomationPoint[] = [2, 8].map((beat) => ({
            beat,
            value: 0.8,
            curve: 'linear',
            tension: 0,
        }));
        pendingPoints.set('t1::gain', nextPoints);
        stopAutomationRecording();
        expect(undoEntries).toHaveLength(1);
        expect(undoEntries[0]?.inverseAction).toMatchObject({
            type: 'restoreAutomationLanePoints',
            payload: { points: peerPoints, comp: { replacement: recorded.writePassComp } },
        });
    });

    it('flushes each active session then clears all recording maps', () => {
        const session = {
            parameterId: 'gain',
            trackId: 't1',
            startBeat: 0,
            lastValue: 0.5 as number | null,
        };
        activeRecording.set('t1::gain', session);
        pendingPoints.set('t1::gain', []);
        touchActive.add('t1::gain');

        stopAutomationRecording();

        expect(flushPendingPoints).toHaveBeenCalledWith('t1::gain', true);
        expect(activeRecording.size).toBe(0);
        expect(pendingPoints.size).toBe(0);
        expect(touchActive.size).toBe(0);
    });

    it('invokes clearPointsInRange for latch mode when a lane exists and pending points extend the session', () => {
        findLaneId.mockReturnValue('lane-a');
        setTracks([{ id: 't1', kind: 'audio', automationMode: 'latch' }]);

        activeRecording.set('t1::gain', {
            parameterId: 'gain',
            trackId: 't1',
            startBeat: 4,
            lastValue: 1,
        });
        pendingPoints.set('t1::gain', [
            { beat: 4, value: 1, curve: 'linear', tension: 0 },
            { beat: 8, value: 0.5, curve: 'linear', tension: 0 },
        ]);

        stopAutomationRecording();

        expect(clearPointsInRange).toHaveBeenCalledWith('lane-a', 4, 8);
        expect(flushPendingPoints).toHaveBeenCalledWith('t1::gain');
    });

    // Regression (Batch B fix 3): write mode also overwrites its recorded span,
    // and that clear must happen once at stop — not per recorded value.
    it('invokes clearPointsInRange once for write mode at stop', () => {
        findLaneId.mockReturnValue('lane-a');
        setTracks([{ id: 't1', kind: 'audio', automationMode: 'write' }]);

        activeRecording.set('t1::gain', {
            parameterId: 'gain',
            trackId: 't1',
            startBeat: 2,
            lastValue: 0.9,
        });
        pendingPoints.set('t1::gain', [
            { beat: 2, value: 0.9, curve: 'linear', tension: 0 },
            { beat: 6, value: 0.3, curve: 'linear', tension: 0 },
        ]);

        stopAutomationRecording();

        expect(clearPointsInRange).toHaveBeenCalledTimes(1);
        expect(clearPointsInRange).toHaveBeenCalledWith('lane-a', 2, 6);
    });

    // The undo-entry decider must see curve-shape-only changes: a pass that
    // moved only a bezier control point or a stair count differs from its
    // baseline in no other field, so a beat/value/curve/tension-only comparison
    // would record the pass with no undo entry.
    it('creates an undo entry when only a control point or stair count changed', () => {
        automationSnapshot.value = {
            lanes: [
                {
                    id: 'lane-a',
                    trackId: 't1',
                    parameterId: 'gain',
                    points: [{ beat: 1, value: 0.5, curve: 'bezier', tension: 0, cp1: { x: 0.8, y: 0.3 } }],
                },
                {
                    id: 'lane-b',
                    trackId: 't1',
                    parameterId: 'pan',
                    points: [{ beat: 2, value: 0.25, curve: 'stairs', tension: 0, stairSteps: 8 }],
                },
            ],
        };
        laneBaselines.set('lane-a', [{ beat: 1, value: 0.5, curve: 'bezier', tension: 0, cp1: { x: 0.2, y: 0.3 } }]);
        laneBaselines.set('lane-b', [{ beat: 2, value: 0.25, curve: 'stairs', tension: 0, stairSteps: 4 }]);

        stopAutomationRecording();

        expect(undoEntries).toHaveLength(2);
        expect(undoEntries[0]?.groupId).toBeTruthy();
        expect(undoEntries[1]?.groupId).toBe(undoEntries[0]?.groupId);
        for (const entry of undoEntries) {
            replayInverse(entry);
        }
        const laneA = automationSnapshot.value?.lanes.find((lane) => lane.id === 'lane-a');
        const laneB = automationSnapshot.value?.lanes.find((lane) => lane.id === 'lane-b');
        expect(laneA?.points[0]?.cp1).toEqual({ x: 0.2, y: 0.3 });
        expect(laneB?.points[0]?.stairSteps).toBe(4);
    });

    // Regression (Batch B fix 6): the undo must be scoped to the recorded lane.
    // The old whole-store snapshot undo reverted concurrent edits to OTHER lanes.
    it('scopes the undo to the recorded lane and preserves a concurrent edit to another lane', () => {
        findLaneId.mockReturnValue('lane-a');
        setTracks([{ id: 't1', kind: 'audio', automationMode: 'write' }]);

        // lane-a starts empty; the recording flush will add a point to it.
        automationSnapshot.value = {
            lanes: [
                { id: 'lane-a', trackId: 't1', parameterId: 'gain', points: [] },
                { id: 'lane-b', trackId: 't2', parameterId: 'pan', points: [] },
            ],
        };

        // flush mutates the real (mocked) store: lane-a gains the recorded point.
        flushPendingPoints.mockImplementation(() => {
            const state = automationSnapshot.value;
            if (!state) {
                return;
            }
            automationSnapshot.value = {
                lanes: state.lanes.map((lane) =>
                    lane.id === 'lane-a'
                        ? { ...lane, points: [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }] }
                        : lane
                ),
            };
        });

        activeRecording.set('t1::gain', {
            parameterId: 'gain',
            trackId: 't1',
            startBeat: 0,
            lastValue: 0.5,
        });
        pendingPoints.set('t1::gain', [{ beat: 1, value: 0.5, curve: 'linear', tension: 0 }]);

        stopAutomationRecording();

        expect(undoEntries).toHaveLength(1);

        // A collaborator edits the UNRELATED lane-b after the recording stops.
        const afterStop = automationSnapshot.value;
        expect(afterStop).not.toBeNull();
        automationSnapshot.value = {
            lanes: afterStop.lanes.map((lane) =>
                lane.id === 'lane-b'
                    ? { ...lane, points: [{ beat: 3, value: 0.2, curve: 'linear', tension: 0 }] }
                    : lane
            ),
        };

        // Undoing the recording must revert lane-a only, leaving lane-b's edit intact.
        replayInverse(undoEntries[0]!);

        const afterUndo = automationSnapshot.value;
        const laneA = afterUndo.lanes.find((lane) => lane.id === 'lane-a');
        const laneB = afterUndo.lanes.find((lane) => lane.id === 'lane-b');
        expect(laneA?.points).toEqual([]);
        expect(laneB?.points).toEqual([{ beat: 3, value: 0.2, curve: 'linear', tension: 0 }]);
    });
});
