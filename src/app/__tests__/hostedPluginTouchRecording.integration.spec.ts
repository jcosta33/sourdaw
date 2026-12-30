import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { spy } from '#/infra/di/testing/spy';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import {
    applyNativeHostedParameterTouch,
    getAudioContext,
    type readAudioEngine,
    registerAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    captureTouchAutomationRecordingAuthority,
    getAutomationHandlers,
    isRecordingAutomation,
    recordAutomationValue,
    setAutomationRecordingDependencies,
    startAutomationRecording,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    isExternalPluginEditorActivationCurrent,
    observeExternalPluginEditorTouches,
} from '#/modules/PluginHost/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { notePanicParticipants, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { initHostedPluginTouchRecording } from '../initHostedPluginTouchRecording';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';

vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    applyNativeHostedParameterTouch: vi.fn(),
    getAudioContext: vi.fn(),
    stopAllScheduled: vi.fn(),
    stopAudioRecording: vi.fn(async () => {}),
    cancelTrackAutomationRamps: vi.fn(),
    stopNativeLiveGraphSession: vi.fn(async () => ({ outcome: 'declined', reason: 'fixture has no audio device' })),
}));
vi.mock('#/modules/PluginHost/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/PluginHost/useCases')>()),
    observeExternalPluginEditorTouches: vi.fn(),
    isExternalPluginEditorActivationCurrent: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

type Touch = Parameters<Parameters<typeof observeExternalPluginEditorTouches>[0]>[0];
let push: (touch: Touch) => void;
let dispose: () => Promise<void>;
let operations: string[];
let refuseWrite: boolean;
let unknownAcquire: boolean;
let nativeCurrent: boolean;
let expectCommittedRelease: boolean;
const address = { instanceId: 'instance', parameterId: 4, generation: 55, gesture: 1 };
const settleGeneratedNotes = async () => {};
notePanicParticipants.configure({ settleGeneratedNotes, voiceReleases: [] });

const initialPoints = [0, 8].map((beat) => ({ beat, value: 0.2, curve: 'linear' as const, tension: 0 }));

async function emit(touch: Touch, count: number): Promise<void> {
    push(touch);
    await vi.waitFor(() => expect(operations).toHaveLength(count));
}

describe('hosted editor Touch composed with the real recorder and Command transaction', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('hosted Touch fixture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        const context = new AudioContext({ sampleRate: 48_000 });
        Object.defineProperties(context, { baseLatency: { value: 0 }, outputLatency: { value: 0 } });
        setAutomationRecordingDependencies({ getAudioContext: () => context, getCompensationDelay: () => 0 });
        vi.mocked(getAudioContext).mockReturnValue(context);
        const engine = new Proxy(spy<ReturnType<typeof readAudioEngine>>(), {
            get(target, key, receiver) {
                if (key === 'context') {
                    return context;
                }
                return Reflect.get(target, key, receiver);
            },
        });
        engine.beginAudioPreviewIntent.mockReturnValue({
            signal: new AbortController().signal,
            isCurrent: () => true,
            release: () => {},
        });
        injectDependencies(stopPlayback, { audioEngine: engine });
        registerAudioEngine(engine);
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 1 });
        const track = createTrack({ id: 'track', name: 'VST3 Touch', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    automationMode: 'touch',
                    devices: [
                        {
                            id: 'device',
                            name: 'VST3 fixture',
                            type: 'plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'vst3:fixture',
                            externalInstanceId: 'instance',
                        },
                    ],
                },
            ],
            selectedTrackId: track.id,
            ghostClips: [],
        });
        automationStore.set({
            lanes: [
                {
                    id: 'ride',
                    trackId: track.id,
                    parameterId: 'device:4',
                    parameterName: 'Cutoff',
                    points: structuredClone(initialPoints),
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
        flushAutomergeStorageWrites();
        startAutomationRecording();
        operations = [];
        refuseWrite = false;
        unknownAcquire = false;
        nativeCurrent = true;
        expectCommittedRelease = true;
        vi.mocked(isExternalPluginEditorActivationCurrent).mockReturnValue(true);
        vi.mocked(observeExternalPluginEditorTouches).mockImplementation((observe) => {
            push = observe;
            return () => {};
        });
        vi.mocked(applyNativeHostedParameterTouch).mockImplementation(async (command) => {
            operations.push(command.operation);
            const identity = {
                instanceId: command.instanceId,
                generation: command.generation,
                gesture: command.gesture,
                operation: command.operation,
            };
            if (unknownAcquire && command.operation === 'acquire') {
                return { ...identity, disposition: 'unobserved', reason: 'callback missing' };
            }
            if (refuseWrite && command.operation === 'write') {
                return { ...identity, disposition: 'refused', reason: 'live slot busy', ownership: 'matching' };
            }
            if (
                command.operation === 'release' &&
                nativeCurrent &&
                !refuseWrite &&
                !unknownAcquire &&
                expectCommittedRelease
            ) {
                const lane = automationStore.value?.lanes.find((candidate) => candidate.id === 'ride');
                expect(lane?.points.some((point) => point.value === 0.7)).toBe(true);
            }
            return {
                ...identity,
                disposition: 'applied',
                frame: operations.length * 24_000,
                loopWraps: 0,
                beat: operations.length + 1,
                sampleRate: 48_000,
                engineIncarnation: 'engine:1',
                isCurrent: () => nativeCurrent,
            };
        });
        dispose = initHostedPluginTouchRecording();
    });
    afterEach(async () => {
        await dispose();
        stopAutomationRecording();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
    });

    it('flushes the real recorded ride before the matching native release', async () => {
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await emit({ ...address, kind: 'release' }, 2);
        await dispose();
        expect(operations).toEqual(['acquire', 'release']);
        expect(automationStore.value?.lanes[0]?.points).toContainEqual({
            beat: 2,
            value: 0.7,
            curve: 'linear',
            tension: 0,
        });
    });

    it('retires a known acquired owner after a later callback refuses its write', async () => {
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        refuseWrite = true;
        await emit({ ...address, kind: 'value', value: 0.9 }, 2);
        await emit({ ...address, kind: 'release' }, 3);
        await dispose();
        expect(operations).toEqual(['acquire', 'write', 'release']);
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('live slot busy'), 'warning');
    });

    it('reports an unobserved acquire, creates no recording, and sends its exact terminal', async () => {
        unknownAcquire = true;
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await emit({ ...address, kind: 'release' }, 2);
        await dispose();
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('callback missing'), 'warning');
    });

    it.each(['stop', 'read'] as const)(
        'withdraws a denied ride through real %s finalization and admits a fresh successful owner',
        async (boundary) => {
            const handler = getAutomationHandlers().recordHostedParameterTouch;
            const execute = handler.execute;
            let calls = 0;
            const withdraw = vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
                const result = execute(action, context);
                calls += 1;
                if (calls === 2) {
                    nativeCurrent = false;
                }
                return result;
            });
            await emit({ ...address, kind: 'value', value: 0.7 }, 1);
            push({ ...address, kind: 'release' });
            await vi.waitFor(() =>
                expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('ride was not saved'), 'warning')
            );
            withdraw.mockRestore();
            expect(operations).toEqual(['acquire']);
            if (boundary === 'read') {
                await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'read' } });
            }
            flushAutomergeStorageWrites();
            expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
            const readDocument = getCrdtDoc<{ automation: NonNullable<typeof automationStore.value> }>('root');
            expect(readDocument?.automation.lanes[0]?.points).toEqual(initialPoints);
            await stopPlayback();
            await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
            expect(applyNativeHostedParameterTouch).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({
                    operation: 'release',
                    generation: 55,
                    gesture: 1,
                    target: { kind: 'device-parameter', trackId: 'track', deviceId: 'device', parameterId: '4' },
                }),
                expect.any(Function)
            );
            flushAutomergeStorageWrites();
            expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
            const document = getCrdtDoc<{ automation: NonNullable<typeof automationStore.value> }>('root');
            expect(document?.automation.lanes[0]?.points).toEqual(initialPoints);
            expect(undoHistoryStore.value?.past).toHaveLength(boundary === 'read' ? 1 : 0);
            expect(
                undoHistoryStore.value?.past.filter(
                    (entry) => entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints'
                )
            ).toEqual([]);

            await executeAppAction(
                { type: 'setAutomationMode', payload: { trackId: 'track', mode: 'touch' } },
                { skipUndo: true }
            );
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
            startAutomationRecording();
            nativeCurrent = true;
            const fresh = { ...address, gesture: 2 };
            expect(transportStore.value?.isPlaying).toBe(true);
            expect(trackStore.value?.tracks[0]?.automationMode).toBe('touch');
            expect(automationStore.value?.lanes[0]?.enabled).toBe(true);
            await emit({ ...fresh, kind: 'value', value: 0.7 }, 3);
            expect(applyNativeHostedParameterTouch).toHaveBeenNthCalledWith(
                3,
                expect.objectContaining({ operation: 'acquire', generation: 55, gesture: 2, value: 0.7 }),
                expect.any(Function)
            );
            await emit({ ...fresh, kind: 'release' }, 4);
            expect(applyNativeHostedParameterTouch).toHaveBeenNthCalledWith(
                4,
                expect.objectContaining({ operation: 'release', generation: 55, gesture: 2 }),
                expect.any(Function)
            );
            await stopPlayback();
            expect(automationStore.value?.lanes[0]?.points.some((point) => point.value === 0.7)).toBe(true);
            flushAutomergeStorageWrites();
            const recordedDocument = getCrdtDoc<{ automation: NonNullable<typeof automationStore.value> }>('root');
            expect(recordedDocument?.automation.lanes[0]?.points).toEqual(automationStore.value?.lanes[0]?.points);
            expect(
                undoHistoryStore.value?.past.filter(
                    (entry) => entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints'
                )
            ).toHaveLength(1);
        }
    );

    it('preserves a prior producer on the denied target when real Stop withdraws the hosted producer', async () => {
        const prior = captureTouchAutomationRecordingAuthority('track', 'device:4');
        recordAutomationValue('track', 'device:4', 0.35, 1.5, prior.owner);
        const handler = getAutomationHandlers().recordHostedParameterTouch;
        const execute = handler.execute;
        let calls = 0;
        const withdraw = vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
            const result = execute(action, context);
            calls += 1;
            if (calls === 2) {
                nativeCurrent = false;
            }
            return result;
        });
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        push({ ...address, kind: 'release' });
        await vi.waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('ride was not saved'), 'warning')
        );
        withdraw.mockRestore();
        await stopPlayback();
        await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
        const points = automationStore.value?.lanes[0]?.points;
        expect(points?.some((point) => point.value === 0.7)).toBe(false);
        expect(points).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(
            undoHistoryStore.value?.past.filter(
                (entry) => entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints'
            )
        ).toHaveLength(1);
    });

    it('keeps admission bound while a native acquire is pending across lane disable and re-add', async () => {
        const apply = vi.mocked(applyNativeHostedParameterTouch).getMockImplementation();
        if (!apply) {
            throw new Error('Expected the native boundary fixture');
        }
        let complete: (() => void) | undefined;
        const observed = new Promise<void>((resolve) => {
            complete = resolve;
        });
        vi.mocked(applyNativeHostedParameterTouch).mockImplementationOnce(async (command, isCurrent) => {
            const receipt = await apply(command, isCurrent);
            await observed;
            return receipt;
        });
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        const lane = automationStore.value?.lanes[0];
        if (!lane || !complete) {
            throw new Error('Expected an admitted acquire and its recording lane');
        }
        expectCommittedRelease = false;
        automationStore.set({ lanes: [{ ...lane, enabled: false }] });
        automationStore.set({ lanes: [lane] });
        complete();
        await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
        await dispose();
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('does not acquire for a disabled track lane even when the same control has an enabled clip lane', async () => {
        const lane = automationStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected the recording lane');
        }
        const lanes = [
            { ...lane, enabled: false },
            { ...lane, id: 'clip-ride', clipId: 'clip' },
        ];
        automationStore.set({ lanes });
        push({ ...address, kind: 'value', value: 0.7 });
        push({ ...address, kind: 'release' });
        await dispose();
        expect(operations).toEqual([]);
        expect(automationStore.value?.lanes).toEqual(lanes);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('pins the track lane behind a clip and preserves an ordinary producer on that clip', async () => {
        const lane = automationStore.value?.lanes[0];
        if (!lane) {
            throw new Error('Expected the recording lane');
        }
        automationStore.set({ lanes: [{ ...lane, id: 'clip-ride', clipId: 'clip' }, lane] });
        const ordinary = captureTouchAutomationRecordingAuthority('track', 'device:4');
        recordAutomationValue('track', 'device:4', 0.35, 1.5, ordinary.owner);
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await vi.waitFor(() => expect(isRecordingAutomation('track', 'device:4')).toBe(true));
        ordinary.release();
        await emit({ ...address, kind: 'release' }, 2);
        await dispose();
        expect(operations).toEqual(['acquire', 'release']);
        const clip = automationStore.value?.lanes.find((candidate) => candidate.id === 'clip-ride');
        const track = automationStore.value?.lanes.find((candidate) => candidate.id === 'ride');
        expect(clip?.points).toContainEqual({ beat: 1.5, value: 0.35, curve: 'linear', tension: 0 });
        expect(clip?.points.some((point) => point.value === 0.7)).toBe(false);
        expect(track?.points).toContainEqual({ beat: 2, value: 0.7, curve: 'linear', tension: 0 });
        expect(track?.points.some((point) => point.value === 0.35)).toBe(false);
    });

    it.each(['stop', 'read'] as const)('flushes a valid bound lane through real %s finalization', async (boundary) => {
        await emit({ ...address, kind: 'value', value: 0.7 }, 1);
        await vi.waitFor(() => expect(isRecordingAutomation('track', 'device:4')).toBe(true));
        if (boundary === 'read') {
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'read' } });
        } else {
            await stopPlayback();
        }
        await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
        expect(automationStore.value?.lanes[0]?.points).toContainEqual({
            beat: 2,
            value: 0.7,
            curve: 'linear',
            tension: 0,
        });
        flushAutomergeStorageWrites();
        const document = getCrdtDoc<{ automation: NonNullable<typeof automationStore.value> }>('root');
        expect(document?.automation.lanes[0]?.points).toEqual(automationStore.value?.lanes[0]?.points);
    });

    it.each(['disabled', 'replaced', 'removed'] as const)(
        'retires a %s bound lane without retargeting and admits a fresh track owner',
        async (change) => {
            await emit({ ...address, kind: 'value', value: 0.7 }, 1);
            await vi.waitFor(() => expect(isRecordingAutomation('track', 'device:4')).toBe(true));
            const lane = automationStore.value?.lanes[0];
            if (!lane) {
                throw new Error('Expected the bound track lane');
            }
            const clip = { ...lane, id: 'clip-ride', clipId: 'clip' };
            expectCommittedRelease = false;
            if (change === 'disabled') {
                automationStore.set({ lanes: [{ ...lane, enabled: false }, clip] });
                automationStore.set({ lanes: [lane, clip] });
            } else if (change === 'replaced') {
                automationStore.set({ lanes: [{ ...lane, id: 'replacement' }, clip] });
            } else {
                automationStore.set({ lanes: [clip] });
            }
            await executeAppAction({ type: 'setAutomationMode', payload: { trackId: 'track', mode: 'read' } });
            await stopPlayback();
            await vi.waitFor(() => expect(operations).toEqual(['acquire', 'release']));
            expect(
                automationStore.value?.lanes.every((candidate) =>
                    candidate.points.every((point) => point.value !== 0.7)
                )
            ).toBe(true);
            expect(
                undoHistoryStore.value?.past.filter(
                    (entry) => entry.kind === 'action' && entry.action.type === 'restoreAutomationLanePoints'
                )
            ).toHaveLength(0);
            expect(applyNativeHostedParameterTouch).toHaveBeenNthCalledWith(
                2,
                expect.objectContaining({ operation: 'release', generation: 55, gesture: 1 }),
                expect.any(Function)
            );

            automationStore.set({ lanes: [lane, clip] });
            await executeAppAction(
                { type: 'setAutomationMode', payload: { trackId: 'track', mode: 'touch' } },
                { skipUndo: true }
            );
            transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 1 });
            startAutomationRecording();
            push({ ...address, kind: 'value', value: 0.95 });
            const fresh = { ...address, gesture: 2 };
            expectCommittedRelease = true;
            await emit({ ...fresh, kind: 'value', value: 0.7 }, 3);
            await emit({ ...fresh, kind: 'release' }, 4);
            await dispose();
            expect(operations).toEqual(['acquire', 'release', 'acquire', 'release']);
            expect(applyNativeHostedParameterTouch).toHaveBeenNthCalledWith(
                3,
                expect.objectContaining({ operation: 'acquire', generation: 55, gesture: 2, value: 0.7 }),
                expect.any(Function)
            );
            const freshLane = automationStore.value?.lanes.find((candidate) => candidate.id === 'ride');
            const clipLane = automationStore.value?.lanes.find((candidate) => candidate.id === 'clip-ride');
            expect(freshLane?.points.some((point) => point.value === 0.7)).toBe(true);
            expect(freshLane?.points.some((point) => point.value === 0.95)).toBe(false);
            expect(clipLane?.points).toEqual(initialPoints);
        }
    );

    it('leaves Read mode untouched', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected project tracks');
        }
        trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, automationMode: 'read' })) });
        push({ ...address, kind: 'value', value: 0.7 });
        push({ ...address, kind: 'release' });
        await dispose();
        expect(operations).toEqual([]);
        expect(automationStore.value?.lanes[0]?.points).toEqual(initialPoints);
    });
});
