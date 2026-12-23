import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A Web MIDI input the take's live route listens on. Stubbed before the MIDI
 * module loads, because its supported-platform check reads `navigator` once at
 * import.
 */
const liveMidi = vi.hoisted(() => {
    const input = Object.assign(new EventTarget(), { id: 'live-input', name: 'Live input', manufacturer: 'Test' });
    const access = { inputs: new Map([[input.id, input]]), outputs: new Map(), onstatechange: null };
    Object.defineProperty(navigator, 'requestMIDIAccess', {
        configurable: true,
        value: () => Promise.resolve(access),
    });
    return { input, inputs: access.inputs };
});

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createEventBus } from '#/infra/events/createEventBus';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    productionBriefAdmissionPort,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
    undoRecordingSettlementPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    destroyWebMidi,
    getWebMidiInputHandlers,
    initWebMidi,
    projectChannelBend,
    planRecordedControllers,
    resetMidiState,
    setMidiInputTrack,
    setRecordingMidiAdmissionPort,
    setWebMidiRuntimeEventBus,
} from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { productionBriefActionBatchAdmission } from '#/modules/Project/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { countSettledTakes, isTransportIdle, stopPlayback } from '#/modules/Transport/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { admitRecordingMidiExpression } from '../../../useCases/recording/admitRecordingMidiExpression';
import { admitRecordingMidiNoteOff } from '../../../useCases/recording/admitRecordingMidiNoteOff';
import { admitRecordingMidiNoteOn } from '../../../useCases/recording/admitRecordingMidiNoteOn';
import { findOpenRecordingMidiAdmission } from '../../../useCases/recording/findOpenRecordingMidiAdmission';
import { findOpenRecordingMidiMemberAdmission } from '../../../useCases/recording/findOpenRecordingMidiMemberAdmission';
import { getRecordingMidiAdmission } from '../../../useCases/recording/getRecordingMidiAdmission';
import { hasAutomaticRecordingMidiCapture } from '../../../useCases/recording/hasAutomaticRecordingMidiCapture';
import { isRecordingMidiInputExcluded } from '../../../useCases/recording/isRecordingMidiInputExcluded';
import { recordingMidiSourceBeatAt } from '../../../useCases/recording/recordingMidiSourceBeatAt';
import { retireRecordingMidiAdmission } from '../../../useCases/recording/retireRecordingMidiAdmission';
import { startRecording } from '../../../useCases/recording/startRecording';
import { stopRecording } from '../../../useCases/recording/stopRecording';
import { takeOwnsRecordingRoot } from '../../../useCases/recording/takeOwnsRecordingRoot';

beforeEach(() => {
    fillCommandRegisteredPorts();
    registerKernelPorts();
});

registerDeviceEnginePorts();
registerSupportingServicePorts();

const TRACK_ID = 'track-midi';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

type ClipRows = {
    cc: unknown[];
    pitchBend: unknown[];
};

function readRows(clipId: string): ClipRows {
    return {
        cc: structuredClone(midiStore.value?.ccByClipId[clipId] ?? []),
        pitchBend: structuredClone(midiStore.value?.pitchBendByClipId[clipId] ?? []),
    };
}

/**
 * An overdub is a take recording into a clip an earlier take already holds
 * rows in. Its controller and pitch-bend rows land when the transport stops
 * recording, and they are one undoable edit: Undo removes exactly the rows the
 * pass added, Redo restores the same rows with the same ids.
 */
describe('overdubbed controller rows and undo', () => {
    let onNotify: ((payload: unknown) => void) | null = null;
    const notificationBus = {
        emit: (event: string, payload: unknown) => {
            if (event === 'ui.notify' && onNotify) {
                onNotify(payload);
            }
            return Promise.resolve();
        },
        on: () => () => {},
    };

    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('overdub controller undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getWebMidiInputHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({
            tracks: [TrackDummy.create({ id: TRACK_ID, kind: 'midi', armed: true, clips: [] })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        setRecordingMidiAdmissionPort({
            admitRecordingMidiNoteOn,
            admitRecordingMidiNoteOff,
            admitRecordingMidiExpression,
            findOpenRecordingMidiAdmission,
            findOpenRecordingMidiMemberAdmission,
            getRecordingMidiAdmission,
            retireRecordingMidiAdmission,
            takeOwnsRecordingRoot,
            recordingMidiSourceBeatAt,
            isRecordingMidiInputExcluded,
        });
        transportStore.set({
            ...transportStore.value!,
            isRecording: false,
            overdubEnabled: false,
            isLooping: false,
            playheadPosition: 4,
        });
        resetMidiState();
        setWebMidiRuntimeEventBus({ eventBus: { emit: () => Promise.resolve(), on: () => () => {} } });
        onNotify = null;
        setNotificationEventBus(notificationBus);
    });

    afterEach(async () => {
        if (activeSnapshotHolds.some((hold) => !hold.released)) {
            for (const hold of activeSnapshotHolds) {
                hold.release();
            }
            await Promise.allSettled(activeSnapshotHolds.map((hold) => hold.settled));
            await transactSnapshot(async () => undefined);
        }
        activeSnapshotHolds.length = 0;
        transportStore.set({ ...transportStore.value!, isRecording: false, overdubEnabled: false });
        destroyWebMidi();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        takeLaneStore.set({ lanes: [] });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    const sendLive = (beat: number, ...bytes: number[]): void => {
        transportStore.set({ ...transportStore.value!, playheadPosition: beat });
        liveMidi.input.dispatchEvent(Object.assign(new Event('midimessage'), { data: Uint8Array.from(bytes) }));
    };

    async function startLiveTake(): Promise<string> {
        await initWebMidi();
        setMidiInputTrack(TRACK_ID);
        const [provisional] = startRecording(4);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        transportStore.set({ ...transportStore.value!, isRecording: true });
        return provisional.id;
    }

    /** A first take that leaves a mod wheel row and a bend row in a committed clip. */
    async function recordFirstTake(): Promise<string> {
        const clipId = await startLiveTake();
        sendLive(4.5, 0xb0, 1, 55);
        sendLive(5, 0xe0, 104, 71);
        await stopRecording(12);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();
        return clipId;
    }

    function beginOverdub(atBeat: number): void {
        transportStore.set({ ...transportStore.value!, overdubEnabled: true });
        expect(startRecording(atBeat)).toEqual([]);
        transportStore.set({ ...transportStore.value!, isRecording: true });
    }

    async function endOverdub(atBeat: number, expectedHistoryLength: number): Promise<void> {
        await stopRecording(atBeat);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        await vi.waitFor(() => {
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(expectedHistoryLength);
        });
        flushAutomergeStorageWrites();
    }

    /** One overdub pass of a mod wheel move, a bend and a pedal held to the stop. */
    function playOverdubPass(): void {
        beginOverdub(6);
        sendLive(6.5, 0xb0, 1, 90);
        sendLive(7, 0xe0, 0, 96);
        sendLive(7.5, 0xb0, 64, 127);
    }

    it('keeps a punch bound when overdub creates no clip and excludes late controller rows', async () => {
        const clipId = await recordFirstTake();
        const original = readRows(clipId);
        const descriptor = Object.getOwnPropertyDescriptor(readAudioEngine().context, 'currentTime');
        let now = 10;
        Object.defineProperty(readAudioEngine().context, 'currentTime', { configurable: true, get: () => now });
        try {
            transportStore.set({ ...transportStore.value!, overdubEnabled: true });
            const provider = () => ({
                status: 'bounded' as const,
                startContextSeconds: 10,
                ending: { contextSeconds: 10.5, midiPosition: { beat: 7, passIndex: 0 } },
            });
            expect(startRecording(6, undefined, undefined, provider)).toEqual([]);
            expect(hasAutomaticRecordingMidiCapture(provider)).toBe(true);
            expect(hasAutomaticRecordingMidiCapture(() => provider())).toBe(false);
            transportStore.set({ ...transportStore.value!, isRecording: true });
            now = 10.25;
            sendLive(6.5, 0xb0, 1, 90);
            sendLive(6.5, 0xe0, 0, 96);
            now = 10.5;
            sendLive(7, 0xb0, 1, 91);
            sendLive(7, 0xe0, 127, 127);
            await endOverdub(8, 2);
            expect(hasAutomaticRecordingMidiCapture(provider)).toBe(false);
            const recorded = readRows(clipId);
            expect(recorded.cc).toEqual([...original.cc, expect.objectContaining({ controller: 1, value: 90 })]);
            expect(recorded.pitchBend).toEqual([...original.pitchBend, expect.objectContaining({ value: 4096 })]);
            await undo();
            expect(readRows(clipId)).toEqual(original);
            await redo();
            expect(readRows(clipId)).toEqual(recorded);
        } finally {
            if (descriptor) {
                Object.defineProperty(readAudioEngine().context, 'currentTime', descriptor);
            } else {
                Reflect.deleteProperty(readAudioEngine().context, 'currentTime');
            }
        }
    });

    it.each(['fresh-arm', 'recreated', 'inserted', 'original-second', 'original-nearest'] as const)(
        'authenticates the actual real controller destination across %s',
        async (route) => {
            const clipId = await recordFirstTake();
            setArrangementEventBus(createEventBus());
            const descriptor = Object.getOwnPropertyDescriptor(readAudioEngine().context, 'currentTime');
            Object.defineProperty(readAudioEngine().context, 'currentTime', { configurable: true, get: () => 10.25 });
            try {
                const originalTarget = route === 'original-second' || route === 'original-nearest';
                const targetTrackId = route === 'fresh-arm' ? 'unrelated-new-midi' : TRACK_ID;
                const targetClipId = route === 'recreated' ? clipId : 'chosen-midi-clip';
                const targetStart = route === 'recreated' || route === 'fresh-arm' ? 4 : 12;
                const targetEnd = targetStart + 4;
                const addTarget = () =>
                    executeAppAction(
                        {
                            type: 'addClip',
                            payload: {
                                id: targetClipId,
                                trackId: targetTrackId,
                                startBeat: targetStart,
                                endBeat: targetEnd,
                                name: 'Chosen MIDI',
                                type: 'midi',
                            },
                        },
                        { skipUndo: true }
                    );
                if (originalTarget) {
                    await addTarget();
                }
                transportStore.set({ ...transportStore.value!, overdubEnabled: true });
                const provider = () => ({
                    status: 'bounded' as const,
                    startContextSeconds: 10,
                    ending: { contextSeconds: 17, midiPosition: { beat: 20, passIndex: 0 } },
                });
                expect(startRecording(6, undefined, undefined, provider)).toEqual([]);
                transportStore.set({ ...transportStore.value!, isRecording: true });
                flushAutomergeStorageWrites();
                if (route === 'fresh-arm') {
                    await executeAppAction(
                        { type: 'addTrack', payload: { id: targetTrackId, kind: 'midi', name: 'Unrelated' } },
                        { skipUndo: true }
                    );
                    await executeAppAction(
                        { type: 'armTrack', payload: { trackId: targetTrackId, armed: true } },
                        { skipUndo: true }
                    );
                } else if (route === 'recreated') {
                    await executeAppAction({ type: 'removeClip', payload: { clipId } }, { skipUndo: true });
                }
                if (!originalTarget) {
                    await addTarget();
                }
                if (route === 'original-nearest') {
                    transportStore.set({ ...transportStore.value!, isLooping: true, loopStart: 12, loopEnd: 20 });
                }
                setMidiInputTrack(targetTrackId);
                let beat = targetStart + 2.5;
                if (route === 'original-nearest') {
                    beat = 17;
                }
                sendLive(beat, 0xb0, 1, 90);
                sendLive(beat, 0xe0, 0, 96);
                const target = trackStore
                    .value!.tracks.find((track) => track.id === targetTrackId)!
                    .clips.find((clip) => clip.id === targetClipId)!;
                let expected: ClipRows = { cc: [], pitchBend: [] };
                if (originalTarget) {
                    expected = {
                        cc: [expect.objectContaining({ controller: 1, value: 90 })],
                        pitchBend: [expect.objectContaining({ value: 4096 })],
                    };
                }
                expect(planRecordedControllers({ clip: target })).toEqual(expected);
                expect(isRecordingMidiInputExcluded(10.25, targetTrackId, targetClipId)).toBe(!originalTarget);
                if (originalTarget) {
                    await endOverdub(20, 2);
                    expect(readRows(targetClipId)).toEqual(expected);
                    await undo();
                    expect(readRows(targetClipId)).toEqual({ cc: [], pitchBend: [] });
                    await redo();
                    expect(readRows(targetClipId)).toEqual(expected);
                } else {
                    await stopRecording(20);
                    transportStore.set({ ...transportStore.value!, isRecording: false });
                    expect(readRows(targetClipId)).toEqual({ cc: [], pitchBend: [] });
                    expect(undoHistoryStore.value!.past).toHaveLength(1);
                }
            } finally {
                if (descriptor) {
                    Object.defineProperty(readAudioEngine().context, 'currentTime', descriptor);
                } else {
                    Reflect.deleteProperty(readAudioEngine().context, 'currentTime');
                }
            }
        }
    );

    it.each(['removed', 'recreated', 'root', 'fresh-arm', 'manual', 'aborted'] as const)(
        'retains only the admitted automatic MIDI target across %s',
        async (route) => {
            const clipId = await recordFirstTake();
            setArrangementEventBus(createEventBus());
            transportStore.set({ ...transportStore.value!, overdubEnabled: true });
            const provider = () => ({
                status: 'bounded' as const,
                startContextSeconds: 10,
                ending: { contextSeconds: 10.5, midiPosition: { beat: 7, passIndex: 0 } },
            });
            expect(startRecording(6, undefined, undefined, provider)).toEqual([]);
            transportStore.set({ ...transportStore.value!, isRecording: true });
            flushAutomergeStorageWrites();
            expect(hasAutomaticRecordingMidiCapture(provider)).toBe(true);
            if (route === 'root') {
                resetCrdtProjectAuthority('replace automatic MIDI target root');
            } else if (route === 'manual') {
                expect(startRecording(6)).toEqual([]);
            } else if (route === 'recreated') {
                await executeAppAction({ type: 'removeClip', payload: { clipId } }, { skipUndo: true });
                await executeAppAction(
                    {
                        type: 'addClip',
                        payload: {
                            id: clipId,
                            trackId: TRACK_ID,
                            startBeat: 4,
                            endBeat: 8,
                            name: 'Replacement MIDI',
                            type: 'midi',
                        },
                    },
                    { skipUndo: true }
                );
            } else if (route === 'aborted') {
                const result = await executeAppActionBatch(
                    [
                        { type: 'removeTrack', payload: { trackId: TRACK_ID } },
                        { type: 'setTrackColor', payload: { trackId: TRACK_ID, color: '#123456' } },
                    ],
                    {
                        shouldExecute: () => {
                            const visible = trackStore.value!.tracks.some((track) => track.id === TRACK_ID);
                            if (!visible) {
                                expect(hasAutomaticRecordingMidiCapture(provider)).toBe(true);
                            }
                            return visible;
                        },
                    }
                );
                expect(result.status).toBe('cancelled');
                expect(hasAutomaticRecordingMidiCapture(provider)).toBe(true);
                await stopRecording(8);
                return;
            } else {
                await executeAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } }, { skipUndo: true });
                if (route === 'fresh-arm') {
                    await executeAppAction(
                        { type: 'addTrack', payload: { id: 'unrelated-new-midi', kind: 'midi', name: 'Unrelated' } },
                        { skipUndo: true }
                    );
                    await executeAppAction(
                        {
                            type: 'addClip',
                            payload: {
                                trackId: 'unrelated-new-midi',
                                startBeat: 4,
                                endBeat: 8,
                                name: 'Unrelated MIDI',
                                type: 'midi',
                            },
                        },
                        { skipUndo: true }
                    );
                    await executeAppAction(
                        { type: 'armTrack', payload: { trackId: 'unrelated-new-midi', armed: true } },
                        { skipUndo: true }
                    );
                }
            }
            expect(hasAutomaticRecordingMidiCapture(provider)).toBe(false);
            await stopRecording(8);
        }
    );

    it('lands the overdub rows as one undo step that removes exactly them and restores the same ids on redo', async () => {
        const clipId = await recordFirstTake();
        const takeRows = readRows(clipId);
        expect(takeRows.cc).toHaveLength(1);
        expect(takeRows.pitchBend).toHaveLength(1);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

        playOverdubPass();
        await endOverdub(8, 2);

        const overdubbedRows = readRows(clipId);
        expect(overdubbedRows.cc.length).toBeGreaterThan(takeRows.cc.length);
        expect(overdubbedRows.pitchBend).toHaveLength(2);
        expect(overdubbedRows.cc.slice(0, takeRows.cc.length)).toEqual(takeRows.cc);

        await undo();
        flushAutomergeStorageWrites();
        expect(readRows(clipId)).toEqual(takeRows);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

        await redo();
        flushAutomergeStorageWrites();
        expect(readRows(clipId)).toEqual(overdubbedRows);
    });

    it('keeps the overdub rows when the earlier take commit is undone and redone around them', async () => {
        const clipId = await recordFirstTake();
        playOverdubPass();
        await endOverdub(8, 2);
        const overdubbedRows = readRows(clipId);

        await undo();
        await undo();
        flushAutomergeStorageWrites();
        expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
        expect(midiStore.value?.pitchBendByClipId[clipId]).toBeUndefined();

        await redo();
        await redo();
        flushAutomergeStorageWrites();
        expect(readRows(clipId)).toEqual(overdubbedRows);
    });

    it('removes the registered-parameter declarations the overdub added along with its own rows', async () => {
        const clipId = await recordFirstTake();
        const takeRows = readRows(clipId);

        // The keyboard moves its bend range to 12 semitones before the pass begins, so the
        // pass's bend replays under a range the earlier take never declared.
        sendLive(5, 0xb0, 101, 0);
        sendLive(5, 0xb0, 100, 0);
        sendLive(5, 0xb0, 6, 12);
        beginOverdub(6);
        sendLive(7, 0xe0, 0, 96);
        await endOverdub(8, 2);

        const overdubbedRows = readRows(clipId);
        const addedCc = overdubbedRows.cc.slice(takeRows.cc.length) as { controller: number }[];
        expect(addedCc.some((row) => row.controller === 101)).toBe(true);

        await undo();
        flushAutomergeStorageWrites();
        expect(readRows(clipId)).toEqual(takeRows);

        await redo();
        flushAutomergeStorageWrites();
        expect(readRows(clipId)).toEqual(overdubbedRows);
    });

    it('leaves a peer edit made after the overdub in place when the overdub is undone', async () => {
        const clipId = await recordFirstTake();
        playOverdubPass();
        await endOverdub(8, 2);
        const [firstRow] = readRows(clipId).cc as { id: string }[];
        const peerRow = { id: 'peer-cc', controller: 7, value: 90, beat: 1, channel: 0 };
        midiStore.set({
            ...midiStore.value!,
            ccByClipId: {
                ...midiStore.value!.ccByClipId,
                [clipId]: [...midiStore.value!.ccByClipId[clipId]!, peerRow],
            },
        });
        flushAutomergeStorageWrites();

        await undo();
        flushAutomergeStorageWrites();

        const remaining = readRows(clipId).cc as { id: string }[];
        expect(remaining.map((row) => row.id)).toEqual([firstRow!.id, 'peer-cc']);
    });

    const activeSnapshotHolds: Array<{ released: boolean; release: () => void; settled: Promise<unknown> }> = [];

    /** Hold the project's snapshot transaction, as a collaboration persist does, until `release` is called. */
    async function holdSnapshotTransaction(): Promise<{ release: () => void; settled: Promise<unknown> }> {
        let releaseImpl!: () => void;
        const released = new Promise<void>((resolve) => {
            releaseImpl = resolve;
        });
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        const settled = transactSnapshot(async () => {
            markStarted();
            await released;
        });
        await started;
        const entry = {
            released: false,
            release: () => {
                entry.released = true;
                releaseImpl();
            },
            settled,
        };
        activeSnapshotHolds.push(entry);
        return { release: entry.release, settled };
    }

    describe('under a production brief lock', () => {
        const notifications: unknown[] = [];

        /** Lock a timeline range, with the admission the app installs at bootstrap. */
        function lockRange(startBeat: number, endBeat: number): void {
            productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                productionBrief: {
                    ...structuredClone(defaultProjectStoreState.productionBrief),
                    locks: [
                        {
                            id: 'lock-range',
                            scope: { kind: 'range', startBeat, endBeat },
                            statement: 'Keep this range',
                            createdAt: 1,
                        },
                    ],
                },
            });
        }

        beforeEach(() => {
            notifications.length = 0;
            onNotify = (payload) => {
                notifications.push(payload);
            };
        });

        afterEach(() => {
            onNotify = null;
            productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
            projectStore.set(structuredClone(defaultProjectStoreState));
        });

        it('lands an overdub into a clip outside every locked range, whatever beat its rows sit at', async () => {
            const clipId = await recordFirstTake();
            lockRange(0, 4);

            playOverdubPass();
            await endOverdub(8, 2);

            expect(readRows(clipId).cc.length).toBeGreaterThan(1);
            expect(readRows(clipId).pitchBend).toHaveLength(2);
            expect(notifications).toEqual([]);
        });

        it('refuses an overdub into a clip the lock covers and leaves its rows as the take left them', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const clipId = await recordFirstTake();
            const takeRows = readRows(clipId);
            lockRange(4, 12);

            playOverdubPass();
            transportStore.set({ ...transportStore.value!, isRecording: false });
            await vi.waitFor(() => {
                expect(warn).toHaveBeenCalledWith(
                    '[MIDI] Recording the overdub controllers failed:',
                    expect.anything()
                );
            });

            expect(readRows(clipId)).toEqual(takeRows);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
            expect(notifications).toContainEqual({
                message: 'Overdub recording could not be saved — its controller data was not kept.',
                level: 'warning',
            });
            warn.mockRestore();
        });
    });

    describe('a pass that ends while an earlier pass into the same clip is still landing', () => {
        it('reads the earlier pass bend at the range it was recorded under, as when the earlier pass lands first', async () => {
            const clipId = await recordFirstTake();
            const held = await holdSnapshotTransaction();

            // Pass 1 bends at the default range of two semitones; its rows wait behind the snapshot.
            beginOverdub(6);
            sendLive(7, 0xe0, 0, 96);
            transportStore.set({ ...transportStore.value!, isRecording: false });

            // The keyboard raises its bend range to twelve, then pass 2 bends earlier in the clip.
            sendLive(7.5, 0xb0, 101, 0);
            sendLive(7.5, 0xb0, 100, 0);
            sendLive(7.5, 0xb0, 6, 12);
            beginOverdub(5.5);
            sendLive(6, 0xe0, 0, 96);
            transportStore.set({ ...transportStore.value!, isRecording: false });

            held.release();
            await held.settled;
            await vi.waitFor(() => {
                expect(midiStore.value?.pitchBendByClipId[clipId]).toHaveLength(3);
            });
            flushAutomergeStorageWrites();

            const clip = trackStore.value!.tracks.flatMap((track) => track.clips).find(({ id }) => id === clipId)!;
            const ranges = projectChannelBend({
                clips: [
                    {
                        clip,
                        controlChanges: midiStore.value!.ccByClipId[clipId] ?? [],
                        pitchBends: midiStore.value!.pitchBendByClipId[clipId] ?? [],
                    },
                ],
                frameAtBeat: (beat) => Math.round(beat * 1000),
            }).map(({ beat, rangeSemitones }) => [beat, rangeSemitones]);

            // Each bend plays under the range live when it was recorded: the first take's and pass 1's
            // under two semitones, pass 2's under twelve.
            expect(ranges).toEqual([
                [5, 2],
                [6, 12],
                [7, 2],
            ]);
        });
    });

    describe('a clip whose controller lists exist but are empty', () => {
        const hasList = (clipId: string): { cc: boolean; pitchBend: boolean } => ({
            cc: Object.hasOwn(midiStore.value?.ccByClipId ?? {}, clipId),
            pitchBend: Object.hasOwn(midiStore.value?.pitchBendByClipId ?? {}, clipId),
        });

        it('keeps the empty lists when the pass is undone, so the split before it can still be undone', async () => {
            const clipId = await startLiveTake();
            sendLive(10, 0xb0, 1, 55);
            sendLive(10, 0xe0, 104, 71);
            await stopRecording(12);
            transportStore.set({ ...transportStore.value!, isRecording: false });
            flushAutomergeStorageWrites();
            const takeRows = readRows(clipId);

            // The rows sit right of the cut, so the left half keeps its lists, emptied.
            await executeAppAction({ type: 'splitClip', payload: { clipId, beat: 8 } });
            flushAutomergeStorageWrites();
            expect(readRows(clipId)).toEqual({ cc: [], pitchBend: [] });
            expect(hasList(clipId)).toEqual({ cc: true, pitchBend: true });
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(2);

            beginOverdub(5);
            sendLive(6, 0xb0, 1, 90);
            await endOverdub(7, 3);
            expect(readRows(clipId).cc).toHaveLength(1);

            await undo();
            flushAutomergeStorageWrites();
            expect(readRows(clipId)).toEqual({ cc: [], pitchBend: [] });
            expect(hasList(clipId)).toEqual({ cc: true, pitchBend: true });

            await undo();
            flushAutomergeStorageWrites();
            const clips = trackStore.value!.tracks.flatMap((track) => track.clips);
            expect(clips.map((clip) => clip.id)).toEqual([clipId]);
            expect(readRows(clipId)).toEqual(takeRows);
        });

        it('still drops a list the pass created when the pass is undone', async () => {
            const clipId = await startLiveTake();
            await stopRecording(12);
            transportStore.set({ ...transportStore.value!, isRecording: false });
            flushAutomergeStorageWrites();
            expect(hasList(clipId)).toEqual({ cc: false, pitchBend: false });

            beginOverdub(6);
            sendLive(6.5, 0xb0, 1, 90);
            await endOverdub(8, 2);
            expect(hasList(clipId)).toEqual({ cc: true, pitchBend: false });

            await undo();
            flushAutomergeStorageWrites();
            expect(hasList(clipId)).toEqual({ cc: false, pitchBend: false });
        });
    });

    describe('stopping the transport while the pass is still landing', () => {
        it('does not settle the stop before the pass has landed, so Undo undoes the pass and not the take', async () => {
            const clipId = await recordFirstTake();
            const takeRows = readRows(clipId);
            const held = await holdSnapshotTransaction();
            playOverdubPass();

            let stopped = false;
            const stopping = stopPlayback().then(() => {
                stopped = true;
            });
            // The stop's own work is main-thread microtasks; a macrotask later it has run all it can.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            const settledEarly = stopped;
            const idleEarly = isTransportIdle();
            held.release();

            expect(settledEarly).toBe(false);
            expect(idleEarly).toBe(false);
            await held.settled;
            await stopping;
            flushAutomergeStorageWrites();
            expect(isTransportIdle()).toBe(true);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(2);

            await undo();
            flushAutomergeStorageWrites();
            expect(readRows(clipId)).toEqual(takeRows);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
        });

        it('counts the landed pass as a settled take, as the commit of a take is', async () => {
            await recordFirstTake();
            const settledBefore = countSettledTakes();
            playOverdubPass();

            await stopPlayback();

            expect(countSettledTakes()).toBe(settledBefore + 1);
        });

        it('settles an overdub that recorded no rows without counting a take', async () => {
            await recordFirstTake();
            const settledBefore = countSettledTakes();
            beginOverdub(6);

            await stopPlayback();

            expect(countSettledTakes()).toBe(settledBefore);
            expect(isTransportIdle()).toBe(true);
        });

        it('Delayed overdub landing behind transactSnapshot', async () => {
            const clipId = await recordFirstTake();
            const takeRows = readRows(clipId);
            const held = await holdSnapshotTransaction();
            playOverdubPass();
            const waitForSettlement = undoRecordingSettlementPort.read('spec');
            const enteredWait = Promise.withResolvers<void>();
            undoRecordingSettlementPort.setProvider(() => {
                const pending = waitForSettlement();
                if (pending) {
                    enteredWait.resolve();
                }
                return pending;
            });
            let undone = false;
            let waitState: 'waiting' | 'settled-early';
            let undoneBeforeRelease: boolean;
            const stopping = stopPlayback();
            const undoing = undo().then(() => {
                undone = true;
            });
            try {
                waitState = await Promise.race([
                    enteredWait.promise.then(() => 'waiting' as const),
                    undoing.then(() => 'settled-early' as const),
                ]);
                undoneBeforeRelease = undone;
            } finally {
                undoRecordingSettlementPort.setProvider(waitForSettlement);
                held.release();
            }
            await held.settled;
            await stopping;
            await undoing;
            flushAutomergeStorageWrites();

            expect(waitState).toBe('waiting');
            expect(undoneBeforeRelease).toBe(false);
            expect(readRows(clipId)).toEqual(takeRows);
            expect(undoHistoryStore.value?.past).toHaveLength(1);

            await redo();
            flushAutomergeStorageWrites();
            expect(readRows(clipId)).not.toEqual(takeRows);
        });

        it('Normal Stop (no transactSnapshot barrier)', async () => {
            const clipId = await recordFirstTake();
            const takeRows = readRows(clipId);
            playOverdubPass();
            const stopping = stopPlayback();
            const undoing = undo();
            await Promise.all([stopping, undoing]);
            flushAutomergeStorageWrites();

            expect(readRows(clipId)).toEqual(takeRows);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
        });

        it('In-flight take commit behind transactSnapshot', async () => {
            const clipId = await startLiveTake();
            sendLive(4.5, 0xb0, 1, 55);
            sendLive(8, 0xe0, 104, 71);
            const held = await holdSnapshotTransaction();
            const waitForSettlement = undoRecordingSettlementPort.read('spec');
            const enteredWait = Promise.withResolvers<void>();
            undoRecordingSettlementPort.setProvider(() => {
                const pending = waitForSettlement();
                if (pending) {
                    enteredWait.resolve();
                }
                return pending;
            });
            let undone = false;
            let waitState: 'waiting' | 'settled-early';
            let undoneBeforeRelease: boolean;
            const stopping = stopPlayback();
            const undoing = undo().then(() => {
                undone = true;
            });
            try {
                waitState = await Promise.race([
                    enteredWait.promise.then(() => 'waiting' as const),
                    undoing.then(() => 'settled-early' as const),
                ]);
                undoneBeforeRelease = undone;
            } finally {
                undoRecordingSettlementPort.setProvider(waitForSettlement);
                held.release();
            }
            await held.settled;
            await stopping;
            await undoing;
            flushAutomergeStorageWrites();

            expect(waitState).toBe('waiting');
            expect(undoneBeforeRelease).toBe(false);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
            expect(undoHistoryStore.value?.future ?? []).toHaveLength(1);
            expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();
        });
    });

    function readRawRows(clipId: string): ClipRows {
        const raw = getCrdtDoc<{
            midi?: {
                ccByClipId?: Record<string, unknown[]>;
                pitchBendByClipId?: Record<string, unknown[]>;
            };
        }>('root');
        return {
            cc: structuredClone(raw?.midi?.ccByClipId?.[clipId] ?? []),
            pitchBend: structuredClone(raw?.midi?.pitchBendByClipId?.[clipId] ?? []),
        };
    }

    function readRawClipIds(): string[] {
        const raw = getCrdtDoc<{ tracks?: { tracks?: { clips: { id: string }[] }[] } }>('root');
        return raw?.tracks?.tracks?.flatMap((track) => track.clips.map((clip) => clip.id)) ?? [];
    }

    function readStoreClipIds(): string[] {
        return trackStore.value?.tracks.flatMap((track) => track.clips.map((clip) => clip.id)) ?? [];
    }

    async function recordClipAt(startBeat: number, endBeat: number): Promise<string> {
        await initWebMidi();
        setMidiInputTrack(TRACK_ID);
        const [provisional] = startRecording(startBeat);
        if (!provisional) {
            throw new Error('expected a provisional recording clip');
        }
        transportStore.set({ ...transportStore.value!, isRecording: true });
        sendLive(startBeat + 0.5, 0xb0, 1, 55);
        sendLive(startBeat + 1, 0xe0, 104, 71);
        await stopRecording(endBeat);
        transportStore.set({ ...transportStore.value!, isRecording: false });
        flushAutomergeStorageWrites();
        return provisional.id;
    }

    describe('a spanning overdub that opens a clip and runs into an existing clip', () => {
        it('lands both the opened clip and the existing clip overdub rows as one undo step', async () => {
            const existingClipId = await recordClipAt(8, 16);
            const existingBefore = readRows(existingClipId);
            expect(existingBefore.cc).toHaveLength(1);
            expect(existingBefore.pitchBend).toHaveLength(1);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);
            const settledBefore = countSettledTakes();

            // Recentre the pitch wheel left off-centre by the first take before opening N.
            sendLive(2, 0xe0, 0, 64);

            // Start recording with overdub enabled in empty space before [8, 16], opening new clip N.
            transportStore.set({ ...transportStore.value!, overdubEnabled: true, playheadPosition: 2 });
            const [openedClip] = startRecording(2);
            if (!openedClip) {
                throw new Error('expected a newly opened provisional clip');
            }
            const newClipId = openedClip.id;
            transportStore.set({ ...transportStore.value!, isRecording: true });

            // Record CC + pitch bend in the opened clip N (beat 3), then advance into existing clip X (beat 10).
            sendLive(3, 0xb0, 1, 64);
            sendLive(3, 0xe0, 0, 80);
            sendLive(10, 0xb0, 1, 96);
            sendLive(10, 0xe0, 0, 96);

            // Stop via the real transport entry point.
            transportStore.set({ ...transportStore.value!, playheadPosition: 12 });
            await stopPlayback();
            flushAutomergeStorageWrites();

            expect(countSettledTakes()).toBe(settledBefore + 1);
            expect(readStoreClipIds()).toContain(newClipId);
            expect(readStoreClipIds()).toContain(existingClipId);
            expect(readRawClipIds()).toContain(newClipId);
            expect(readRawClipIds()).toContain(existingClipId);

            const openedRows = readRows(newClipId);
            expect(openedRows.cc).toHaveLength(1);
            expect(openedRows.pitchBend).toHaveLength(1);
            const existingAfter = readRows(existingClipId);
            expect(existingAfter.cc).toHaveLength(2);
            expect(existingAfter.pitchBend).toHaveLength(2);
            expect(readRawRows(existingClipId)).toEqual(existingAfter);
            const pastBeforeUndo = undoHistoryStore.value?.past ?? [];
            expect(pastBeforeUndo).toHaveLength(3);
            const [openedEntry, overdubEntry] = pastBeforeUndo.slice(-2);
            expect(openedEntry?.groupId).toBeDefined();
            expect(openedEntry?.groupId).toBe(overdubEntry?.groupId);

            await undo();
            flushAutomergeStorageWrites();

            expect(readStoreClipIds()).toEqual([existingClipId]);
            expect(readRawClipIds()).toEqual([existingClipId]);
            expect(midiStore.value?.ccByClipId[newClipId]).toBeUndefined();
            expect(midiStore.value?.pitchBendByClipId[newClipId]).toBeUndefined();
            expect(readRawRows(newClipId)).toEqual({ cc: [], pitchBend: [] });
            expect(readRows(existingClipId)).toEqual(existingBefore);
            expect(readRawRows(existingClipId)).toEqual(existingBefore);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

            await redo();
            flushAutomergeStorageWrites();

            expect(readStoreClipIds()).toContain(newClipId);
            expect(readStoreClipIds()).toContain(existingClipId);
            expect(readRawClipIds()).toContain(newClipId);
            expect(readRawClipIds()).toContain(existingClipId);
            expect(readRows(newClipId)).toEqual(openedRows);
            expect(readRawRows(newClipId)).toEqual(openedRows);
            expect(readRows(existingClipId)).toEqual(existingAfter);
            expect(readRawRows(existingClipId)).toEqual(existingAfter);
        });

        it('keeps the newly opened clip and warns when a production brief lock refuses the existing clip overdub', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const notifications: unknown[] = [];
            onNotify = (payload) => {
                notifications.push(payload);
            };
            productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
            try {
                const existingClipId = await recordClipAt(8, 16);
                const existingBefore = readRows(existingClipId);
                expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

                // Lock [12, 16]: overlaps existing clip X ([8, 16]) while leaving N ([2, 12]) unlocked.
                projectStore.set({
                    ...structuredClone(defaultProjectStoreState),
                    productionBrief: {
                        ...structuredClone(defaultProjectStoreState.productionBrief),
                        locks: [
                            {
                                id: 'lock-existing',
                                scope: { kind: 'range', startBeat: 12, endBeat: 16 },
                                statement: 'Keep existing clip',
                                createdAt: 1,
                            },
                        ],
                    },
                });

                sendLive(2, 0xe0, 0, 64);
                transportStore.set({ ...transportStore.value!, overdubEnabled: true, playheadPosition: 2 });
                const [openedClip] = startRecording(2);
                if (!openedClip) {
                    throw new Error('expected a newly opened provisional clip');
                }
                const newClipId = openedClip.id;
                transportStore.set({ ...transportStore.value!, isRecording: true });

                sendLive(3, 0xb0, 1, 64);
                sendLive(3, 0xe0, 0, 80);
                sendLive(10, 0xb0, 1, 96);
                sendLive(10, 0xe0, 0, 96);

                transportStore.set({ ...transportStore.value!, playheadPosition: 12 });
                await stopPlayback();
                flushAutomergeStorageWrites();

                // N commits and is kept; X is untouched; #5584 warning notification is emitted.
                expect(readStoreClipIds()).toContain(newClipId);
                expect(readRawClipIds()).toContain(newClipId);
                expect(readRows(newClipId).cc).toHaveLength(1);
                expect(readRows(newClipId).pitchBend).toHaveLength(1);
                expect(readRows(existingClipId)).toEqual(existingBefore);
                expect(readRawRows(existingClipId)).toEqual(existingBefore);
                expect(warn).toHaveBeenCalledWith(
                    '[MIDI] Recording the overdub controllers failed:',
                    expect.anything()
                );
                expect(notifications).toContainEqual({
                    message: 'Overdub recording could not be saved — its controller data was not kept.',
                    level: 'warning',
                });
                expect(undoHistoryStore.value?.past ?? []).toHaveLength(2);

                // Clear the lock before undoing N; discardRecording's retiredTakeLanes carries X's lane.
                projectStore.set(structuredClone(defaultProjectStoreState));
                await undo();
                flushAutomergeStorageWrites();
                expect(readStoreClipIds()).toEqual([existingClipId]);
                expect(readRawClipIds()).toEqual([existingClipId]);
                expect(readRows(existingClipId)).toEqual(existingBefore);
                expect(readRawRows(existingClipId)).toEqual(existingBefore);
            } finally {
                onNotify = null;
                productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
                projectStore.set(structuredClone(defaultProjectStoreState));
                warn.mockRestore();
            }
        });

        it('lands both the opened clip and the existing clip overdub rows as one undo step with an automatic punch bound', async () => {
            const trackBId = 'track-midi-b';
            const existingClipId = 'clip-existing-b';
            await executeAppAction(
                { type: 'addTrack', payload: { id: trackBId, kind: 'midi', name: 'Track B' } },
                { skipUndo: true }
            );
            await executeAppAction(
                { type: 'armTrack', payload: { trackId: trackBId, armed: true } },
                { skipUndo: true }
            );
            await executeAppAction(
                {
                    type: 'addClip',
                    payload: {
                        id: existingClipId,
                        trackId: trackBId,
                        startBeat: 0,
                        endBeat: 12,
                        name: 'Existing B',
                        type: 'midi',
                    },
                },
                { skipUndo: true }
            );
            const existingBefore = readRows(existingClipId);
            const descriptor = Object.getOwnPropertyDescriptor(readAudioEngine().context, 'currentTime');
            let now = 10;
            Object.defineProperty(readAudioEngine().context, 'currentTime', { configurable: true, get: () => now });
            try {
                await initWebMidi();
                setMidiInputTrack(TRACK_ID);
                transportStore.set({ ...transportStore.value!, overdubEnabled: true, playheadPosition: 2 });
                const provider = () => ({
                    status: 'bounded' as const,
                    startContextSeconds: 10,
                    ending: { contextSeconds: 15, midiPosition: { beat: 12, passIndex: 0 } },
                });
                const [openedClip] = startRecording(2, undefined, undefined, provider);
                if (!openedClip) {
                    throw new Error('expected a newly opened provisional clip');
                }
                const newClipId = openedClip.id;
                transportStore.set({ ...transportStore.value!, isRecording: true });

                now = 10.5;
                sendLive(3, 0xb0, 1, 64);
                sendLive(3, 0xe0, 0, 80);
                setMidiInputTrack(trackBId);
                now = 14;
                sendLive(10, 0xb0, 1, 96);
                sendLive(10, 0xe0, 0, 96);

                now = 15;
                transportStore.set({ ...transportStore.value!, playheadPosition: 12 });
                await stopPlayback();
                flushAutomergeStorageWrites();

                const openedRows = readRows(newClipId);
                expect(openedRows.cc).toHaveLength(1);
                expect(openedRows.pitchBend).toHaveLength(1);
                const existingAfter = readRows(existingClipId);
                expect(existingAfter.cc).toHaveLength(1);
                expect(existingAfter.pitchBend).toHaveLength(1);
                const pastBeforeUndo = undoHistoryStore.value?.past ?? [];
                expect(pastBeforeUndo).toHaveLength(2);
                expect(pastBeforeUndo[0]?.groupId).toBeDefined();
                expect(pastBeforeUndo[0]?.groupId).toBe(pastBeforeUndo[1]?.groupId);

                await undo();
                flushAutomergeStorageWrites();
                expect(readStoreClipIds()).toEqual([existingClipId]);
                expect(readRawClipIds()).toEqual([existingClipId]);
                expect(readRows(existingClipId)).toEqual(existingBefore);
                expect(readRawRows(existingClipId)).toEqual(existingBefore);
                expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);

                await redo();
                flushAutomergeStorageWrites();
                expect(readStoreClipIds()).toContain(newClipId);
                expect(readStoreClipIds()).toContain(existingClipId);
                expect(readRawClipIds()).toContain(newClipId);
                expect(readRawClipIds()).toContain(existingClipId);
                expect(readRows(newClipId)).toEqual(openedRows);
                expect(readRawRows(newClipId)).toEqual(openedRows);
                expect(readRows(existingClipId)).toEqual(existingAfter);
                expect(readRawRows(existingClipId)).toEqual(existingAfter);
            } finally {
                if (descriptor) {
                    Object.defineProperty(readAudioEngine().context, 'currentTime', descriptor);
                } else {
                    Reflect.deleteProperty(readAudioEngine().context, 'currentTime');
                }
            }
        });

        it('reports the detached overdub failure when the opened clip is also refused on the same root', async () => {
            const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const notifications: unknown[] = [];
            onNotify = (payload) => {
                notifications.push(payload);
            };
            productionBriefAdmissionPort.setGuard(productionBriefActionBatchAdmission.capture);
            try {
                const existingClipId = await recordClipAt(8, 16);
                const existingBefore = readRows(existingClipId);

                // Lock [2, 8]: covers N ([2, 12]) while leaving X ([8, 16]) unlocked.
                projectStore.set({
                    ...structuredClone(defaultProjectStoreState),
                    productionBrief: {
                        ...structuredClone(defaultProjectStoreState.productionBrief),
                        locks: [
                            {
                                id: 'lock-opened',
                                scope: { kind: 'range', startBeat: 2, endBeat: 8 },
                                statement: 'Keep opened range',
                                createdAt: 1,
                            },
                        ],
                    },
                });

                sendLive(2, 0xe0, 0, 64);
                transportStore.set({ ...transportStore.value!, overdubEnabled: true, playheadPosition: 2 });
                const [openedClip] = startRecording(2);
                if (!openedClip) {
                    throw new Error('expected a newly opened provisional clip');
                }
                const newClipId = openedClip.id;
                transportStore.set({ ...transportStore.value!, isRecording: true });

                sendLive(3, 0xb0, 1, 64);
                sendLive(3, 0xe0, 0, 80);
                sendLive(10, 0xb0, 1, 96);
                sendLive(10, 0xe0, 0, 96);

                transportStore.set({ ...transportStore.value!, playheadPosition: 12 });
                await stopPlayback();
                flushAutomergeStorageWrites();

                expect(readStoreClipIds()).not.toContain(newClipId);
                expect(readRawClipIds()).not.toContain(newClipId);
                expect(readRows(existingClipId)).toEqual(existingBefore);
                expect(readRawRows(existingClipId)).toEqual(existingBefore);
                expect(warn).toHaveBeenCalledWith(
                    '[MIDI] Recording the overdub controllers failed:',
                    expect.anything()
                );
                expect(notifications).toContainEqual({
                    message: 'Overdub recording could not be saved — its controller data was not kept.',
                    level: 'warning',
                });
            } finally {
                onNotify = null;
                productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
                projectStore.set(structuredClone(defaultProjectStoreState));
                warn.mockRestore();
            }
        });
    });

    describe('a take into a clip whose commit has not run', () => {
        it('commits with its clip and adds no undo step of its own', async () => {
            const clipId = await startLiveTake();
            sendLive(4.5, 0xb0, 1, 55);
            const held = await holdSnapshotTransaction();
            transportStore.set({ ...transportStore.value!, isRecording: false });
            const stoppingFirst = stopRecording(8);

            // The next take begins inside the clip while the first commit still waits.
            beginOverdub(6);
            sendLive(6.5, 0xb0, 64, 127);
            sendLive(7, 0xb0, 64, 0);
            transportStore.set({ ...transportStore.value!, isRecording: false });
            held.release();
            await held.settled;
            await stoppingFirst;
            flushAutomergeStorageWrites();

            const rows = (midiStore.value?.ccByClipId[clipId] ?? []).map(({ controller, value }) => ({
                controller,
                value,
            }));
            expect(rows).toEqual([
                { controller: 1, value: 55 },
                { controller: 64, value: 127 },
                { controller: 64, value: 0 },
            ]);
            expect(undoHistoryStore.value?.past ?? []).toHaveLength(1);

            await undo();
            flushAutomergeStorageWrites();
            expect(midiStore.value?.ccByClipId[clipId]).toBeUndefined();

            await redo();
            flushAutomergeStorageWrites();
            expect(midiStore.value?.ccByClipId[clipId]).toHaveLength(3);
        });
    });
});
