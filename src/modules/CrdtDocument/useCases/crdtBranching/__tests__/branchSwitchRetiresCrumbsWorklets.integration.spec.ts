import { waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { captureAgentProjectInspectionState } from '#/app/captureCommandBatchPreflightState';
import { initDeviceStateReconciliation } from '#/app/initDeviceStateReconciliation';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink, createAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { setCrumbsEventBus } from '#/modules/Crumbs/stores';
import {
    captureCrumbsEngine,
    ensureCrumbsInstanceFromProject,
    initCrumbsDeviceStatePersistence,
    switchCrumbsMode,
    syncCrumbsNativeInstances,
} from '#/modules/Crumbs/useCases';

import { BRANCH_STATE_TRANSACTION_LOCK_NAME } from '../../../repositories/withBranchStateLock';
import { agentProjectRepairStateStore } from '../../../stores/agentProjectRepairStateStore';
import { agentProjectInspectionPort } from '../../agentProjectInspectionPort';
import { captureProjectRootIdentity } from '../../captureProjectRootIdentity';
import { getCrdtDoc } from '../../getCrdtDoc';
import { inspectCurrentAgentProjectRepairState } from '../../inspectCurrentAgentProjectRepairState';
import { mutateCrdtDoc } from '../../mutateCrdtDoc';
import { projectCrdtToStores } from '../../projection/projectProjection';
import { registerCrdtStorageRuntime } from '../../registerCrdtStorageRuntime';
import { removeCrdtDoc } from '../../removeCrdtDoc';
import { resetCrdtProjectAuthority } from '../../resetCrdtProjectAuthority';
import { runCrdtPersistenceOperation } from '../../runCrdtPersistenceOperation';
import { forkProjectBranch } from '../forkProjectBranch';
import { switchBranch } from '../switchBranch';

vi.mock('../../compactProject', () => ({
    compactProject: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../runCrdtPersistenceOperation', () => ({
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
}));

registerDeviceEnginePorts();
registerKernelPorts();

type Root = {
    tracks: { selectedTrackId: string | null; tracks: Track[] };
    timeSignatureMap: { changes: Array<{ beat: number; denominator: number; id: string; numerator: number }> };
};

const TRACK_ID = 'crumbs-retirement-track';
const DEVICE_ID = 'crumbs-retirement-device';

let stop: (() => void) | undefined;
let stopCrumbsPersistence: (() => void) | undefined;
let stopCrumbsSync: (() => void) | undefined;
let engine: ReturnType<typeof createAudioEngine> | undefined;

afterEach(async () => {
    stop?.();
    stop = undefined;
    stopCrumbsSync?.();
    stopCrumbsSync = undefined;
    stopCrumbsPersistence?.();
    stopCrumbsPersistence = undefined;
    try {
        await engine?.dispose();
    } finally {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        agentProjectRepairStateStore.set(null);
        vi.unstubAllGlobals();
    }
});

function crumbsDeviceState(
    filePath: string | null,
    mode: 'quick' | 'drum' = 'quick'
): Track['devices'][number]['deviceState'] {
    const deviceState: Track['devices'][number]['deviceState'] = {
        version: 1,
        data: {
            mode,
            activeSample: null,
        },
    };
    if (filePath !== null) {
        deviceState.data.activeSample = {
            sampleId: 1,
            sampleRate: 48000,
            channels: 1,
            frameCount: 2000,
            durationSecs: 2000 / 48000,
            detectedRoot: 60,
            detectedBpm: null,
            category: 'tonal',
            filePath,
            fileName: filePath.slice(1),
        };
    }
    return deviceState;
}

function crumbsTrack(filePath: string | null): Track {
    const track = createTrack({ id: TRACK_ID, name: 'Crumbs', kind: 'midi', withoutDefaultDevice: true });
    track.devices = [
        {
            id: DEVICE_ID,
            name: 'Crumbs',
            type: 'builtin-crumbs',
            bypassed: false,
            parameterValues: {},
            deviceState: crumbsDeviceState(filePath),
        },
    ];
    return track;
}

it('keeps Crumbs live across fork and rollback and projects incoming branches before rehydration', async () => {
    fillActionDispatchRegisteredPorts();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setCrumbsEventBus({ emit: () => Promise.resolve() });
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Crumbs retirement branch switch');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    agentProjectInspectionPort.setProvider(captureAgentProjectInspectionState);
    agentProjectRepairStateStore.set(null);

    const locks = createControlledLockManager();
    vi.stubGlobal('navigator', { ...navigator, locks: locks.locks });
    const capturedSamples: Array<{ deviceId: string; filePath: string | null }> = [];
    const prepareCrumbsDevice: Parameters<typeof configureAudioDeviceRuntimeSink>[0]['prepareCrumbsDevice'] = async ({
        deviceId,
    }) => {
        const state = captureCrumbsEngine({ deviceId });
        capturedSamples.push({ deviceId, filePath: state?.filePath ?? null });
        return 'ready';
    };
    configureAudioDeviceRuntimeSink({
        ...createNoopAudioDeviceRuntimeSink(),
        prepareCrumbsDevice,
    });
    vi.stubGlobal(
        'AudioWorkletNode',
        class {
            port = {
                onmessage: null as ((event: MessageEvent) => void) | null,
                postMessage: vi.fn((message: { type?: string }) => {
                    if (message.type === 'init') {
                        queueMicrotask(() =>
                            this.port.onmessage?.(new MessageEvent('message', { data: { type: 'ready' } }))
                        );
                    }
                }),
                close: vi.fn(),
            };
            parameters = new Map<string, AudioParam>();
            connect = vi.fn();
            disconnect = vi.fn();
        }
    );
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])))
    );
    const context = createMockAudioContext();
    vi.stubGlobal('AudioContext', function AudioContextFixture() {
        return context;
    });
    engine = createAudioEngine();
    fillAudioEngineToken(engine);
    await engine.initialize();

    const master = createTrack({ id: 'master', name: 'Master', kind: 'master', withoutDefaultDevice: true });
    master.outputId = 'hw_out';
    mutateCrdtDoc<Root>({
        id: 'root',
        changeFn: (doc) => {
            doc.tracks = { selectedTrackId: null, tracks: [master, crumbsTrack('/a.wav')] };
            doc.timeSignatureMap = { changes: [{ beat: 0, denominator: 4, id: 'ts-0', numerator: 4 }] };
        },
    });
    projectCrdtToStores({ resetProjections: true });
    expect(inspectCurrentAgentProjectRepairState()).toBeNull();

    const branchId = await forkProjectBranch('Empty');
    mutateCrdtDoc<Root>({
        id: 'root',
        changeFn: (doc) => {
            const crumbs = doc.tracks.tracks.find((track) => track.id === TRACK_ID)?.devices[0];
            if (!crumbs) {
                throw new Error('Expected the forked Crumbs device');
            }
            crumbs.deviceState = crumbsDeviceState(null, 'drum');
        },
    });
    projectCrdtToStores();

    stopCrumbsPersistence = initCrumbsDeviceStatePersistence();
    stop = initDeviceStateReconciliation();
    stopCrumbsSync = syncCrumbsNativeInstances();
    expect(projectTrackToLiveStrip({ trackId: TRACK_ID })).toMatchObject({
        acceptance: 'accepted',
        application: 'applied',
    });
    await waitFor(() => {
        expect(engine?.getTrackStrip(TRACK_ID)?.deviceNodes[0]?.crumbsControls?.ready).toBe(true);
    });

    const emptyNode = engine.getTrackStrip(TRACK_ID)?.deviceNodes[0];
    capturedSamples.length = 0;
    await switchBranch('main');
    await waitFor(() => {
        const node = engine?.getTrackStrip(TRACK_ID)?.deviceNodes[0];
        expect(node).not.toBe(emptyNode);
        expect(node?.crumbsControls?.ready).toBe(true);
    });
    expect(capturedSamples).toContainEqual({ deviceId: DEVICE_ID, filePath: '/a.wav' });

    capturedSamples.length = 0;
    const sampleNode = engine.getTrackStrip(TRACK_ID)?.deviceNodes[0];
    const rootBeforeFork = captureProjectRootIdentity();
    const forkPersistence = Promise.withResolvers<void>();
    vi.mocked(runCrdtPersistenceOperation).mockImplementationOnce(() => forkPersistence.promise);
    const forking = forkProjectBranch('Rejected Crumbs fork');
    const forkOutcome = expect(forking).rejects.toThrow('quota exceeded');
    await waitFor(() => expect(captureProjectRootIdentity()).not.toBe(rootBeforeFork));
    const failedForkRoot = captureProjectRootIdentity();
    forkPersistence.reject(new Error('quota exceeded'));
    await forkOutcome;
    expect(captureProjectRootIdentity()).not.toBe(failedForkRoot);
    expect(engine.getTrackStrip(TRACK_ID)?.deviceNodes[0]).toBe(sampleNode);
    expect(sampleNode?.crumbsControls?.ready).toBe(true);
    expect(capturedSamples).toEqual([]);

    await forkProjectBranch('Live Crumbs fork');
    expect(engine.getTrackStrip(TRACK_ID)?.deviceNodes[0]).toBe(sampleNode);
    expect(sampleNode?.crumbsControls?.ready).toBe(true);
    expect(capturedSamples).toEqual([]);

    const rootBeforeSwitch = captureProjectRootIdentity();
    let releaseBranchState!: () => void;
    const branchStateHeld = new Promise<void>((resolve) => {
        releaseBranchState = resolve;
    });
    const held = locks.locks.request(BRANCH_STATE_TRANSACTION_LOCK_NAME, async () => {
        await branchStateHeld;
    });
    const switching = switchBranch(branchId);
    await waitFor(() => expect(captureProjectRootIdentity()).not.toBe(rootBeforeSwitch));
    await waitFor(() => {
        expect(engine?.getTrackStrip(TRACK_ID)?.deviceNodes[0]?.crumbsControls).toBeUndefined();
    });

    // A panel opening now must not seed a session from the outgoing stores.
    ensureCrumbsInstanceFromProject(DEVICE_ID);

    // Let the document-change sweep run while the branch transaction still holds the outgoing stores.
    await Promise.resolve();
    const capturesWhileBlocked = [...capturedSamples];
    const controlsWhileBlocked = engine.getTrackStrip(TRACK_ID)?.deviceNodes[0]?.crumbsControls;
    releaseBranchState();
    await held;
    await switching;

    expect(capturesWhileBlocked).toEqual([]);
    expect(controlsWhileBlocked).toBeUndefined();
    await waitFor(() => {
        expect(capturedSamples).toContainEqual({ deviceId: DEVICE_ID, filePath: null });
        const node = engine?.getTrackStrip(TRACK_ID)?.deviceNodes[0];
        expect(node).not.toBe(sampleNode);
        expect(node?.crumbsControls?.ready).toBe(true);
    });
    expect(capturedSamples.some((capture) => capture.filePath === '/a.wav')).toBe(false);
    expect(JSON.stringify(getCrdtDoc('root'))).not.toContain('/a.wav');

    await switchCrumbsMode(DEVICE_ID, 'slice');
    await waitFor(() => {
        const crumbs = getCrdtDoc<Root>('root')?.tracks.tracks.find((track) => track.id === TRACK_ID)?.devices[0];
        expect(crumbs?.deviceState).toMatchObject({ data: { mode: 'slice', activeSample: null } });
    });
    expect(JSON.stringify(getCrdtDoc('root'))).not.toContain('/a.wav');
});
