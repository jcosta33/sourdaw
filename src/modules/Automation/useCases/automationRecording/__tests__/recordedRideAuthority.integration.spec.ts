import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    isAppActionCommittedError,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { type AppAction } from '#/utils/handlerContract';

import { type AutomationLane, type AutomationPoint, type AutomationWritePassComp } from '../../../models/Automation';
import { automationStore, type AutomationStoreState } from '../../../stores/automationStore';
import { getAutomationHandlers } from '../../getAutomationHandlers';
import { pendingAutoMatch } from '../autoMatchState';
import { createHostedTouchAutomationRecording } from '../createHostedTouchAutomationRecording';
import { isRecordingAutomation } from '../isRecordingAutomation';
import { makeKey } from '../makeKey';
import { pendingHostedTouchRecordings } from '../pendingHostedTouchRecordings';
import { recordAutomationValue } from '../recordAutomationValue';
import { setAutomationRecordingDependencies } from '../recordingDependencies';
import { activeRecording, pendingPoints, touchActive } from '../recordingSessionState';
import { releaseTouchAutomation } from '../releaseTouchAutomation';
import { startAutomationRecording } from '../startAutomationRecording';
import { stopAutomationRecording } from '../stopAutomationRecording';
import { withheldTouchTerminals } from '../withheldTouchTerminalState';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

type Root = {
    automation: AutomationStoreState;
    tracks: Pick<TrackStoreState, 'tracks'>;
};

let recordingContext: AudioContext;

function getRecordingContext(): AudioContext {
    return recordingContext;
}

function getTrackCompensationDelay(): number {
    return 0.125;
}

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Expected the real recording project');
    }
    return document;
}

function points(pairs: readonly (readonly [number, number])[]): AutomationPoint[] {
    return pairs.map(([beat, value]) => ({ beat, value, curve: 'linear', tension: 0 }));
}

const baseline = points([
    [0, 0.11],
    [1.25, 0.22],
    [4, 0.44],
    [7.5, 0.66],
    [12, 0.77],
]);
const touched = points([
    [0, 0.11],
    [1.25, 0.22],
    [1.5, 0.8],
    [2.5, 0.2],
    [3.5, 0.8],
    // The Touch return point: the old lane's line at the last captured beat.
    // It follows that beat's captured point so the lane steps back onto the
    // curve the gesture never touched (a linear re-anchoring of 1.25 -> 4).
    [3.5, 0.4],
    [4, 0.44],
    [7.5, 0.66],
    [12, 0.77],
]);
const rideLane: AutomationLane = {
    id: 'recorded-gain',
    trackId: 'recording-track',
    parameterId: 'gain',
    parameterName: 'Gain',
    points: baseline,
    objects: [],
    visible: true,
    enabled: true,
    collapsed: false,
    minValue: 0,
    maxValue: 1,
};
const keeperLane: AutomationLane = {
    id: 'keeper-pan',
    trackId: 'keeper-track',
    parameterId: 'pan',
    parameterName: 'Pan',
    points: [
        { id: 'keeper-start', beat: 0, value: -0.65, curve: 'step', tension: 0 },
        { id: 'keeper-end', beat: 9.5, value: 0.3, curve: 'linear', tension: 0.4 },
    ],
    objects: [],
    visible: true,
    enabled: true,
    collapsed: true,
    minValue: -1,
    maxValue: 1,
    color: '#aabbcc',
};

function expectLanes(
    recordedPoints: AutomationPoint[],
    keeperEnabled: boolean,
    writePassComp?: AutomationWritePassComp
): void {
    flushAutomergeStorageWrites();
    const recordedLane: AutomationLane = { ...structuredClone(rideLane), points: recordedPoints };
    if (writePassComp !== undefined) {
        recordedLane.writePassComp = structuredClone(writePassComp);
    }
    const expected = {
        lanes: [recordedLane, { ...structuredClone(keeperLane), enabled: keeperEnabled }],
    };
    expect(root().automation).toStrictEqual(expected);
    expect(automationStore.value).toStrictEqual(expected);
}

function captureWritePassComp(committedPoints: readonly AutomationPoint[]): {
    points: AutomationPoint[];
    writePassComp: AutomationWritePassComp;
} {
    const comp = root().automation.lanes[0]?.writePassComp;
    if (!comp) {
        throw new Error('Expected writePassComp on the recorded Gain lane');
    }
    const passId = comp.editId;
    const originalPassId = comp.passes[0]?.id;
    if (typeof passId !== 'string' || passId.length === 0) {
        throw new Error('Expected non-empty writePassComp editId');
    }
    if (typeof originalPassId !== 'string' || originalPassId.length === 0) {
        throw new Error('Expected non-empty original pass id');
    }
    expect(originalPassId).not.toBe(passId);

    let recordedIndex = 0;
    const expectedPoints = committedPoints.map((point) => {
        if (point.beat < 1 || point.beat > 7.5) {
            return { ...point };
        }
        const id = `auto-point-${passId}-${recordedIndex}`;
        recordedIndex += 1;
        return { ...point, id };
    });
    const expectedComp: AutomationWritePassComp = {
        editId: passId,
        editPoints: expectedPoints.filter((point) => point.id !== undefined),
        passes: [
            { id: originalPassId, kind: 'original', startBeat: 1, endBeat: 7.5, points: baseline },
            { id: passId, kind: 'recorded', startBeat: 1, endBeat: 7.5, points: expectedPoints },
        ],
        selection: [{ passId, startBeat: 1, endBeat: 7.5 }],
    };
    return { points: expectedPoints, writePassComp: expectedComp };
}

const cases = [
    {
        mode: 'write',
        release: false,
        committed: points([
            [0, 0.11],
            [1.5, 0.8],
            [2.5, 0.2],
            [3.5, 0.8],
            [7.5, 0.8],
            [12, 0.77],
        ]),
    },
    {
        mode: 'latch',
        release: false,
        committed: points([
            [0, 0.11],
            [1.25, 0.22],
            [1.5, 0.8],
            [2.5, 0.2],
            [3.5, 0.8],
            [7.5, 0.8],
            [12, 0.77],
        ]),
    },
    { mode: 'touch', release: true, committed: touched },
] as const;

describe('recorded automation ride project authority and guarded action history', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('recorded ride authority');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearActionHistory();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const context = new AudioContext({ sampleRate: 48_000 });
        Object.defineProperties(context, {
            baseLatency: { value: 0.0625 },
            outputLatency: { value: 0.0625 },
        });
        // At 48 kHz, 3,000 + 3,000 hardware and 6,000 track frames are
        // 0.25 seconds: exactly 0.5 beat at this fixture's flat 120 BPM.
        recordingContext = context;
        setAutomationRecordingDependencies({
            getAudioContext: getRecordingContext,
            getCompensationDelay: getTrackCompensationDelay,
        });
    });

    afterEach(() => {
        stopAutomationRecording();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('consumes hosted claims once through Command and retains the recorded pass Undo', async () => {
        const track = createTrack({ id: 'recording-track', name: 'Ride', kind: 'audio', withoutDefaultDevice: true });
        const keeper = createTrack({ id: 'keeper-track', name: 'Keeper', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }, keeper],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: structuredClone([rideLane, keeperLane]) });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        let nativeCurrent = true;
        const recorder = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => nativeCurrent);
        expect(recorder).toBeDefined();
        if (!recorder) {
            throw new Error('Expected the hosted recording owner');
        }
        const previousMetadata = structuredClone(actionHistoryStore.value);
        const staleReceipt = pendingHostedTouchRecordings.nextReceipt;
        expect(await recorder.sample(0.8, 2, 0)).toBe(true);
        expect(pendingHostedTouchRecordings.requests.size).toBe(0);
        await executeAppAction({
            type: 'recordHostedParameterTouch',
            payload: {
                receiptId: staleReceipt,
                trackId: track.id,
                parameterId: 'gain',
                laneId: rideLane.id,
            },
        });
        expect(await recorder.sample(0.2, 3, 0)).toBe(true);
        expect(await recorder.sample(0.8, 4, 0)).toBe(true);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expectLanes(baseline, true);
        expect(await recorder.release()).toBe(true);
        expect(await recorder.release()).toBe(false);
        expectLanes(touched, true);
        stopAutomationRecording(8);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(actionHistoryStore.value).toStrictEqual(previousMetadata);
        await undo();
        expectLanes(baseline, true);
        await redo();
        expectLanes(touched, true);
        nativeCurrent = false;
        const expired = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => nativeCurrent);
        expect(await expired?.sample(0.9, 5, 0)).toBe(false);
        expect(pendingHostedTouchRecordings.requests.size).toBe(0);
        expectLanes(touched, true);
        await expired?.discard();
    });

    it('refuses a consumed finish whose commit is withdrawn and restores pending samples and AutoMatch', async () => {
        const track = createTrack({ id: 'recording-track', name: 'Ride', kind: 'audio', withoutDefaultDevice: true });
        const keeper = createTrack({ id: 'keeper-track', name: 'Keeper', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }, keeper],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: structuredClone([rideLane, keeperLane]) });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        let nativeCurrent = true;
        const recorder = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => nativeCurrent);
        if (!recorder) {
            throw new Error('Expected the hosted recorder');
        }
        expect(await recorder.sample(0.8, 2, 0)).toBe(true);
        const key = makeKey(track.id, 'gain');
        const hostedKey = Array.from(activeRecording).find(([, session]) => session.lanePin)?.[0];
        if (!hostedKey) {
            throw new Error('Expected the private recording session');
        }
        const samplesBefore = structuredClone(pendingPoints.get(hostedKey));
        pendingAutoMatch.set(key, { releasedValue: 0.25, startedAtSeconds: 1 });
        const handler = getAutomationHandlers().recordHostedParameterTouch;
        const execute = handler.execute;
        const withdraw = vi.spyOn(handler, 'execute').mockImplementationOnce((action, context) => {
            const result = execute(action, context);
            nativeCurrent = false;
            return result;
        });
        expect(await recorder.release()).toBe(false);
        withdraw.mockRestore();
        expectLanes(baseline, true);
        expect(pendingPoints.get(hostedKey)).toEqual(samplesBefore);
        expect(pendingAutoMatch.get(key)).toEqual({ releasedValue: 0.25, startedAtSeconds: 1 });
        expect(touchActive.has(hostedKey)).toBe(true);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(pendingHostedTouchRecordings.requests.size).toBe(0);
        await recorder.discard();
    });

    it('ends a native pass when wraps advance even if the next raw beat is higher', async () => {
        const track = createTrack({ id: 'recording-track', name: 'Ride', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: [structuredClone(rideLane)] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        const recorder = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => true);
        if (!recorder) {
            throw new Error('Expected the native pass recorder');
        }
        expect(await recorder.sample(0.8, 2, 0)).toBe(true);
        expect(await recorder.sample(0.2, 3, 2)).toBe(true);
        expect(automationStore.value?.lanes[0]?.points).toContainEqual({
            beat: 1.5,
            value: 0.8,
            curve: 'linear',
            tension: 0,
        });
        const hostedSession = Array.from(activeRecording).find(([, session]) => session.lanePin);
        if (!hostedSession) {
            throw new Error('Expected the private recording session');
        }
        expect(pendingPoints.get(hostedSession[0])).toEqual([{ beat: 2.5, value: 0.2, curve: 'linear', tension: 0 }]);
        await recorder.discard();
    });

    it('keeps an earlier committed native pass while Stop withdraws the denied terminal pass', async () => {
        const track = createTrack({ id: 'recording-track', name: 'Ride', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: [structuredClone(rideLane)] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        let nativeCurrent = true;
        const recorder = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => nativeCurrent);
        if (!recorder) {
            throw new Error('Expected the hosted recorder');
        }
        expect(await recorder.sample(0.8, 2, 0)).toBe(true);
        expect(await recorder.sample(0.2, 3, 1)).toBe(true);
        const committedPass = structuredClone(automationStore.value?.lanes[0]?.points);
        const handler = getAutomationHandlers().recordHostedParameterTouch;
        const execute = handler.execute;
        const withdraw = vi.spyOn(handler, 'execute').mockImplementationOnce((action, context) => {
            const result = execute(action, context);
            nativeCurrent = false;
            return result;
        });
        expect(await recorder.release()).toBe(false);
        withdraw.mockRestore();
        expect(await recorder.sample(0.9, 4, 1)).toBe(false);
        expect(await recorder.release()).toBe(false);
        stopAutomationRecording(8);
        expect(automationStore.value?.lanes[0]?.points).toEqual(committedPass);
        expect(automationStore.value?.lanes[0]?.points.some((point) => point.value === 0.2)).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await recorder.discard();
    });

    it.each(['before-ack', 'after-ack'] as const)(
        'preserves an actually committed ride when publication fails %s',
        async (failureAt) => {
            const track = createTrack({
                id: 'recording-track',
                name: 'Ride',
                kind: 'audio',
                withoutDefaultDevice: true,
            });
            trackStore.set({
                tracks: [{ ...track, automationMode: 'touch' }],
                selectedTrackId: track.id,
                ghostClips: [],
            });
            automationStore.set({ lanes: [structuredClone(rideLane)] });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
            flushAutomergeStorageWrites();
            startAutomationRecording();
            const recorder = createHostedTouchAutomationRecording(track.id, 'gain', rideLane.id, () => true);
            if (!recorder) {
                throw new Error('Expected the hosted recorder');
            }
            expect(await recorder.sample(0.8, 2, 0)).toBe(true);
            const handler = getAutomationHandlers().recordHostedParameterTouch;
            if (handler.previewExecution !== 'unsupported-external') {
                throw new Error('Expected the external recording handler contract');
            }
            const execute = handler.execute;
            const publication = vi.spyOn(handler, 'execute').mockImplementationOnce(async (action, context) => {
                const result = await execute(action, context);
                if (!result || result.status !== 'written') {
                    throw new Error('Expected the real recording handler result');
                }
                return {
                    status: result.status,
                    commitValidation: {
                        documentId: 'root',
                        beforeCommit: () => null,
                        validateDocument: () => null,
                        release: () => {},
                        afterPublication: () => {
                            if (failureAt === 'before-ack') {
                                throw new Error('publication failed before acknowledgement');
                            }
                        },
                    },
                    afterCommit: () => {
                        if (failureAt === 'after-ack') {
                            throw new Error('publication failed after acknowledgement');
                        }
                    },
                    afterAmbiguousCommit: () => {
                        throw new Error('publication reconciliation could not settle');
                    },
                };
            });
            let failure: unknown;
            try {
                await recorder.release();
            } catch (error) {
                failure = error;
            }
            publication.mockRestore();
            expect(isAppActionCommittedError(failure)).toBe(true);
            expect(withheldTouchTerminals.size).toBe(failureAt === 'before-ack' ? 1 : 0);
            const committed = structuredClone(automationStore.value?.lanes[0]?.points);
            expect(committed).toContainEqual({ beat: 1.5, value: 0.8, curve: 'linear', tension: 0 });
            stopAutomationRecording(8);
            expect(automationStore.value?.lanes[0]?.points).toEqual(committed);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await recorder.discard();
            expect(withheldTouchTerminals.size).toBe(0);
        }
    );

    it.each(cases)(
        '$mode ride survives real Undo/Redo while preserving other edits',
        async ({ mode, release, committed }) => {
            const track = createTrack({
                id: 'recording-track',
                name: 'Ride',
                kind: 'audio',
                withoutDefaultDevice: true,
            });
            const keeper = createTrack({
                id: 'keeper-track',
                name: 'Keeper',
                kind: 'audio',
                withoutDefaultDevice: true,
            });
            trackStore.set({
                tracks: [{ ...track, automationMode: mode }, keeper],
                selectedTrackId: track.id,
                ghostClips: [],
            });
            automationStore.set({ lanes: structuredClone([rideLane, keeperLane]) });
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
            flushAutomergeStorageWrites();
            const priorEdit = {
                type: 'renameTrack',
                payload: { trackId: 'keeper-track', name: 'Keeper renamed', expectedName: 'Keeper' },
            } satisfies AppAction;
            await executeAppAction(priorEdit);
            expect(undoHistoryStore.value?.past).toHaveLength(1);

            startAutomationRecording();
            recordAutomationValue('recording-track', 'gain', 0.8, 2);
            recordAutomationValue('recording-track', 'gain', 0.2, 3);
            recordAutomationValue('recording-track', 'gain', 0.8, 4);
            expect(isRecordingAutomation('recording-track', 'gain')).toBe(true);
            if (release) {
                releaseTouchAutomation('recording-track', 'gain');
                expect(isRecordingAutomation('recording-track', 'gain')).toBe(false);
                // Touch has already written before stop must capture its undo entry.
                expectLanes(touched, true);
            } else {
                expectLanes(baseline, true);
            }
            expect(undoHistoryStore.value?.past).toHaveLength(1);

            const previousEntryIds = (undoHistoryStore.value?.past ?? []).map((entry) => entry.id);
            expect(previousEntryIds).toHaveLength(1);
            const previousMetadata = structuredClone(actionHistoryStore.value);
            const projectedTracks = structuredClone(trackStore.value);
            const rawTracks = structuredClone(root().tracks);
            expect(projectedTracks?.tracks[1]?.name).toBe('Keeper renamed');
            expect(root().tracks.tracks[1]?.name).toBe('Keeper renamed');

            stopAutomationRecording(8);

            let expectedPoints: AutomationPoint[] = [...committed];
            let expectedComp: AutomationWritePassComp | undefined;
            if (mode === 'write') {
                const captured = captureWritePassComp(committed);
                expectedPoints = captured.points;
                expectedComp = captured.writePassComp;
            }

            expectLanes(expectedPoints, true, expectedComp);
            expect(isRecordingAutomation('recording-track', 'gain')).toBe(false);
            const recordedEntry = undoHistoryStore.value?.past.at(-1);
            expect(recordedEntry).toMatchObject({
                kind: 'action',
                label: 'Record Automation',
                groupId: expect.any(String),
                groupLabel: 'Record Automation',
            });
            if (recordedEntry?.kind !== 'action') {
                throw new Error('Expected action undo entry for the recorded pass');
            }
            const expectedActionPayload: Extract<AppAction, { type: 'restoreAutomationLanePoints' }>['payload'] = {
                laneId: 'recorded-gain',
                points: expectedPoints,
                expectedPoints: baseline,
            };
            const expectedInversePayload: Extract<AppAction, { type: 'restoreAutomationLanePoints' }>['payload'] = {
                laneId: 'recorded-gain',
                points: baseline,
                expectedPoints: expectedPoints,
            };
            if (expectedComp !== undefined) {
                expectedActionPayload.comp = { expected: null, replacement: expectedComp };
                expectedInversePayload.comp = { expected: expectedComp, replacement: null };
            }
            expect(recordedEntry.action).toStrictEqual({
                type: 'restoreAutomationLanePoints',
                payload: expectedActionPayload,
            });
            expect(recordedEntry.inverseAction).toStrictEqual({
                type: 'restoreAutomationLanePoints',
                payload: expectedInversePayload,
            });
            expect(undoHistoryStore.value?.past.map((entry) => entry.kind)).toEqual(['action', 'action']);
            // The recording's replay capability stays local; prior durable metadata survives.
            expect(actionHistoryStore.value).toStrictEqual(previousMetadata);

            // A later real write must survive the ride's captured before/after
            // snapshots. Decline its history so the next Undo still targets the ride.
            const keeperEdit = {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: 'keeper-pan', enabled: false },
            } satisfies AppAction;
            await executeAppAction(keeperEdit, { skipUndo: true });
            expectLanes(expectedPoints, false, expectedComp);
            expect(undoHistoryStore.value?.past.at(-1)?.id).toBe(recordedEntry.id);

            await undo();

            expectLanes(baseline, false);
            expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual(previousEntryIds);
            expect(undoHistoryStore.value?.future.map((entry) => entry.id)).toEqual([recordedEntry.id]);
            expect(trackStore.value).toStrictEqual(projectedTracks);
            expect(root().tracks).toStrictEqual(rawTracks);

            await redo();

            expectLanes(expectedPoints, false, expectedComp);
            expect(undoHistoryStore.value?.past.map((entry) => entry.id)).toEqual([
                ...previousEntryIds,
                recordedEntry.id,
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
            expect(trackStore.value).toStrictEqual(projectedTracks);
            expect(root().tracks).toStrictEqual(rawTracks);
            expect(actionHistoryStore.value).toStrictEqual(previousMetadata);
        }
    );

    it('keeps a held Touch ride alive when a mode-changing transaction aborts', async () => {
        const track = createTrack({
            id: 'recording-track',
            name: 'Ride',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: structuredClone([rideLane]) });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();

        startAutomationRecording();
        recordAutomationValue('recording-track', 'gain', 0.8, 2);
        recordAutomationValue('recording-track', 'gain', 0.2, 3);
        const key = makeKey('recording-track', 'gain');

        const shouldCommit = vi.fn(() => false);
        await executeAppAction(
            {
                type: 'setAutomationMode',
                payload: { trackId: 'recording-track', mode: 'read', expectedMode: 'touch' },
            },
            { shouldCommit }
        );

        expect(shouldCommit).toHaveBeenCalledTimes(1);
        expect(trackStore.value?.tracks.find((candidate) => candidate.id === 'recording-track')?.automationMode).toBe(
            'touch'
        );
        expect(automationStore.value?.lanes.find((lane) => lane.id === 'recorded-gain')?.points).toEqual(baseline);
        expect(activeRecording.get(key)?.touchGesture).toBe(true);
        expect(activeRecording.get(key)?.lastValue).toBe(0.2);
        expect(pendingPoints.get(key)).toHaveLength(2);
        expect(touchActive.has(key)).toBe(true);
    });

    it('lets a released Touch ride own its undo history after a committed switch to Read', async () => {
        const track = createTrack({
            id: 'recording-track',
            name: 'Ride',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'touch' }],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: structuredClone([rideLane]) });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();

        startAutomationRecording();
        recordAutomationValue('recording-track', 'gain', 0.8, 2);
        recordAutomationValue('recording-track', 'gain', 0.2, 3);
        const key = makeKey('recording-track', 'gain');

        await executeAppAction({
            type: 'setAutomationMode',
            payload: { trackId: 'recording-track', mode: 'read', expectedMode: 'touch' },
        });

        expect(trackStore.value?.tracks.find((candidate) => candidate.id === 'recording-track')?.automationMode).toBe(
            'read'
        );
        expect(activeRecording.get(key)?.lastValue).toBeNull();
        expect(touchActive.has(key)).toBe(false);
        const released = structuredClone(
            automationStore.value?.lanes.find((lane) => lane.id === 'recorded-gain')?.points ?? []
        );
        expect(released.length).toBeGreaterThan(baseline.length);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        stopAutomationRecording(8);

        expect(automationStore.value?.lanes.find((lane) => lane.id === 'recorded-gain')?.points).toEqual(released);
        expect(undoHistoryStore.value?.past.at(-1)?.label).toBe('Record Automation');

        await undo();

        expect(automationStore.value?.lanes.find((lane) => lane.id === 'recorded-gain')?.points).toEqual(baseline);

        await redo();

        expect(automationStore.value?.lanes.find((lane) => lane.id === 'recorded-gain')?.points).toEqual(released);
    });

    it('finalizes a Touch gesture armed after Latch when a committed switch goes to Read', async () => {
        const track = createTrack({
            id: 'recording-track',
            name: 'Ride',
            kind: 'audio',
            withoutDefaultDevice: true,
        });
        trackStore.set({
            tracks: [{ ...track, automationMode: 'latch' }],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({ lanes: structuredClone([rideLane]) });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();

        startAutomationRecording();
        recordAutomationValue('recording-track', 'gain', 0.4, 1);
        await executeAppAction({
            type: 'setAutomationMode',
            payload: { trackId: 'recording-track', mode: 'touch', expectedMode: 'latch' },
        });
        recordAutomationValue('recording-track', 'gain', 0.8, 2);
        await executeAppAction({
            type: 'setAutomationMode',
            payload: { trackId: 'recording-track', mode: 'read', expectedMode: 'touch' },
        });

        const key = makeKey('recording-track', 'gain');
        expect(activeRecording.get(key)?.lastValue).toBeNull();
        expect(activeRecording.get(key)?.touchGesture).toBeUndefined();
        expect(pendingPoints.get(key)).toHaveLength(0);
        expect(touchActive.has(key)).toBe(false);
    });
});
