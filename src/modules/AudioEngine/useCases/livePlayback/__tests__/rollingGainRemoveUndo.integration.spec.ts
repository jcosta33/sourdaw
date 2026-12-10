import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Device } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    projectTrackToLiveStrip,
    runtimeGraphTopology,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, undo } from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import {
    setNotificationEventBus,
    type NotifyPayload,
    type ConfirmPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

import type { AudioGraphApplyResult, AudioGraphBackend, AudioGraphCommand } from '../../../models/AudioGraphBackend';
import { audioEngine } from '../../../repositories/createWebAudioEngine';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureRuntimeGraphProjectRevisionValidator } from '../../configureRuntimeGraphProjectRevisionValidator';
import { configureRuntimeGraphTopologyValidator } from '../../configureRuntimeGraphTopologyValidator';
import { initEngineDeviceCollaborators } from '../../initEngineDeviceCollaborators';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { recordNativeChains } from '../recordNativeChains';

const audio = await vi.hoisted(async () => {
    const { createMockAudioContext } = await import('#/helpers/__tests__/audioContext.mock');
    const context = createMockAudioContext();
    vi.stubGlobal(
        'AudioContext',
        class {
            constructor() {
                return context;
            }
        }
    );
    return {
        MeterWorklet: class {
            port = { postMessage: vi.fn(), close: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
        },
    };
});

const trackId = 'rolling-audio';
const gainId = 'gain';
const initialGain = 0;
const editedGain = -12;
const gain: Device = {
    id: gainId,
    name: 'Gain',
    type: 'builtin-gain',
    bypassed: false,
    parameterValues: { 'gain-level': initialGain },
};

let stopProjection: (() => void) | undefined;

function projectDevices() {
    return trackStore.value?.tracks.find((track) => track.id === trackId)?.devices;
}

function webStrip() {
    const strip = audioEngine.getTrackStrip(trackId);
    if (!strip) {
        throw new Error('Expected a persistent Web Audio strip');
    }
    return strip;
}

function webGain() {
    const device = webStrip().deviceNodes.find((node) => node.deviceId === gainId);
    const param = device?.inputNode;
    if (!param || !('gain' in param)) {
        throw new Error('Expected a persistent Web Audio Gain node');
    }
    return param as GainNode;
}

function insertCommand() {
    return expect.objectContaining({
        kind: 'insert-device',
        trackId,
        index: 0,
        device: expect.objectContaining({ id: gainId, parameterValues: { gain_db: initialGain } }),
    });
}

function scalarCommand(value: number): AudioGraphCommand {
    return {
        kind: 'set-device-parameters',
        target: { trackId, deviceId: gainId },
        values: { gain_db: value },
    };
}

beforeEach(async () => {
    registerDeviceEnginePorts();
    setNotificationEventBus(
        createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>()
    );
    fillActionDispatchRegisteredPorts();
    vi.stubGlobal('AudioWorkletNode', audio.MeterWorklet);
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('rolling Gain Remove/Undo');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    stopProjection = setupProjectionBridge();
    projectCrdtToStores();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    audioEngine.resetGraph();
    configureRuntimeGraphProjectRevisionValidator((revision) => revision === captureProjectRevision());
    configureRuntimeGraphTopologyValidator(runtimeGraphTopology.matchesCurrentProject);
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    initEngineDeviceCollaborators();
    await audioEngine.initialize();

    const track = createTrack({ id: trackId, name: 'Rolling audio', kind: 'audio' });
    track.devices = [gain];
    trackStore.set({ tracks: [track], selectedTrackId: trackId });
    flushAutomergeStorageWrites();
    expect(projectTrackToLiveStrip({ trackId })).toMatchObject({ acceptance: 'accepted', application: 'applied' });
    expect(projectDevices()).toEqual([gain]);
    expect(webGain().gain.value).toBe(1);
});

afterEach(async () => {
    await nativeLiveGraphSession.pending;
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.rolling = false;
    nativeLiveGraphSession.carriedStripIds = new Set();
    nativeLiveGraphSession.nativeChainByStripId = new Map();
    nativeLiveGraphSession.lastDeferredChainNotice = null;
    audioEngine.resetGraph();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    configureRuntimeGraphProjectRevisionValidator(null);
    configureRuntimeGraphTopologyValidator(null);
    audioEngine.setUseCaseDeviceCollaborators(null);
    clearUndoHistory();
    clearHandlerRegistry();
    stopProjection?.();
    stopProjection = undefined;
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    vi.unstubAllGlobals();
});

const removeCommand: AudioGraphCommand = { kind: 'remove-device', trackId, deviceId: gainId };
const restoreRefusal = 'Injected refusal of same-ID Gain restoration';
const unknownDevice = 'Unknown native Gain device';

type RestoreResult = 'accepted' | 'refused';

type NativeRequest = {
    command: AudioGraphCommand;
    reportedBefore: readonly string[] | undefined;
    bodyBefore: number | null;
    reply?: AudioGraphApplyResult;
};

function rejected(reason: string): AudioGraphApplyResult {
    return { acceptance: 'rejected', application: 'not-applied', reason };
}

function stripReport(deviceIds: readonly string[]) {
    return { kind: 'track' as const, id: trackId, deviceIds };
}

function startNativeGain(restore: RestoreResult) {
    const removeReply = Promise.withResolvers<void>();
    const requests: NativeRequest[] = [];
    let nativeGain: number | null = initialGain;
    let revision = 0;

    function applied() {
        revision += 1;
        return {
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            runtimeRevision: revision,
            reports: [stripReport(nativeGain === null ? [] : [gainId])],
        };
    }

    async function applyCommand(command: AudioGraphCommand): Promise<AudioGraphApplyResult> {
        switch (command.kind) {
            case 'remove-device':
                nativeGain = null;
                await removeReply.promise;
                return applied();
            case 'insert-device':
                if (restore === 'refused') {
                    return rejected(restoreRefusal);
                }
                nativeGain = command.device.parameterValues.gain_db ?? null;
                return applied();
            case 'set-device-parameters':
                if (nativeGain === null) {
                    return rejected(unknownDevice);
                }
                nativeGain = command.values.gain_db ?? nativeGain;
                return applied();
            case 'set-device-bypass':
                return nativeGain === null ? rejected(unknownDevice) : applied();
            default:
                throw new Error(`Unexpected native graph command ${command.kind}`);
        }
    }

    const backend: AudioGraphBackend = {
        backendId: 'rolling-gain-native',
        async apply({ commands: [command, ...rest] }) {
            if (!command || rest.length > 0) {
                throw new Error('Expected exactly one command at the native Gain boundary');
            }
            const request: NativeRequest = {
                command,
                reportedBefore: nativeLiveGraphSession.nativeChainByStripId.get(trackId),
                bodyBefore: nativeGain,
            };
            requests.push(request);
            request.reply = await applyCommand(command);
            return request.reply;
        },
        dispose() {},
    };

    nativeLiveGraphSession.backend = backend;
    nativeLiveGraphSession.rolling = true;
    nativeLiveGraphSession.carriedStripIds = new Set([trackId]);
    recordNativeChains(applied().reports);
    return { releaseRemove: removeReply.resolve, requests, bodyGain: () => nativeGain };
}

function expectNativeTopology(requests: readonly NativeRequest[], restore: RestoreResult) {
    const [remove, insert] = requests;
    expect(remove).toMatchObject({
        command: removeCommand,
        reportedBefore: [gainId],
        bodyBefore: initialGain,
        reply: { application: 'applied', reports: [stripReport([])] },
    });
    expect(insert).toMatchObject({
        command: insertCommand(),
        reportedBefore: [],
        bodyBefore: null,
        reply:
            restore === 'accepted'
                ? { application: 'applied', reports: [stripReport([gainId])] }
                : rejected(restoreRefusal),
    });
}

function expectNativeWrites(requests: readonly NativeRequest[], restore: RestoreResult) {
    // Undo publishes the restored default and bypass before the scalar edit.
    const writes = [
        scalarCommand(initialGain),
        {
            kind: 'set-device-bypass',
            target: { trackId, deviceId: gainId },
            bypassed: false,
        },
        scalarCommand(editedGain),
    ];
    const expected =
        restore === 'accepted'
            ? writes.map((command) =>
                  expect.objectContaining({
                      command,
                      reportedBefore: [gainId],
                      bodyBefore: initialGain,
                      reply: expect.objectContaining({ application: 'applied' }),
                  })
              )
            : [];
    expect(requests.slice(2)).toEqual(expected);
}

async function editGainAfterUndo(original: GainNode) {
    await expect(undo()).resolves.toEqual({ headConsumed: true });
    expect(projectDevices()).toEqual([gain]);
    const restored = webGain();
    expect(restored).not.toBe(original);
    expect(restored.gain.value).toBe(1);
    expect(webStrip().gainNode.connect).toHaveBeenCalledWith(restored);
    expect(restored.connect).toHaveBeenCalledWith(webStrip().preFaderTap);
    await expect(
        executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: gainId, paramId: 'gain-level', value: editedGain },
        })
    ).resolves.toBeUndefined();
    expect(projectDevices()?.[0]?.parameterValues).toEqual({ 'gain-level': editedGain });
    expect(restored.gain.value).toBeCloseTo(10 ** (editedGain / 20));
    return restored;
}

describe('rolling Gain Remove and Undo before the native remove reply', () => {
    it.each(['accepted', 'refused'] as const)(
        'sends parameter and bypass writes to the restored Gain only when the native insert is %s',
        async (restore) => {
            const native = startNativeGain(restore);
            const original = webGain();
            const fader = webStrip().faderNode;
            try {
                await expect(
                    executeAppAction({
                        type: 'removeDevice',
                        payload: { deviceId: gainId },
                    })
                ).resolves.toBeUndefined();
                await vi.waitFor(() => expect(native.requests[0]?.command).toEqual(removeCommand));
                expect(projectDevices()).toEqual([]);
                expect(webStrip().deviceNodes).toEqual([]);
                expect(native.bodyGain()).toBeNull();

                const restored = await editGainAfterUndo(original);
                expect(nativeLiveGraphSession.nativeChainByStripId.get(trackId)).toEqual([gainId]);
                expect(native.requests.map(({ command }) => command)).toEqual([removeCommand]);
                expect(webStrip().faderNode).toBe(fader);

                native.releaseRemove();
                await nativeLiveGraphSession.pending;

                expectNativeTopology(native.requests, restore);
                expect(nativeLiveGraphSession.nativeChainByStripId.get(trackId)).toEqual(
                    restore === 'accepted' ? [gainId] : []
                );
                expect(native.bodyGain()).toBe(restore === 'accepted' ? editedGain : null);
                expect(webStrip().faderNode).toBe(fader);
                expect(webGain()).toBe(restored);
                expect(restored.gain.value).toBeCloseTo(10 ** (editedGain / 20));
                expectNativeWrites(native.requests, restore);
            } finally {
                native.releaseRemove();
                await nativeLiveGraphSession.pending;
            }
        }
    );
});
