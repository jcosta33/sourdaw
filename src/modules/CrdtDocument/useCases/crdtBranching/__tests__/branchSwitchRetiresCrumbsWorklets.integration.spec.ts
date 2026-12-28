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
import { createTrack, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink, createAudioEngine } from '#/modules/AudioEngine/useCases';
import { captureCrumbsEngine } from '#/modules/Crumbs/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    captureProjectRootIdentity,
    inspectCurrentAgentProjectRepairState,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { BRANCH_STATE_TRANSACTION_LOCK_NAME } from '../../../repositories/withBranchStateLock';
import { forkProjectBranch } from '../forkProjectBranch';
import { switchBranch } from '../switchBranch';

vi.mock('../../compactProject', () => ({
    compactProject: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../runCrdtPersistenceOperation', () => ({
    runCrdtPersistenceOperation: vi.fn(() => Promise.resolve()),
}));

// Only carrier construction is substituted; graph admission, strip projection and the runtime sink stay real.
vi.mock('#/modules/AudioEngine/engine/CrumbsNode', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/engine/CrumbsNode')>();
    return {
        ...actual,
        createCrumbsNode: async (context: AudioContext) => {
            const node = context.createGain();
            Object.assign(node, { port: { postMessage: vi.fn(), close: vi.fn() } });
            const noop = () => {};
            return {
                workletNode: node,
                ready: Promise.resolve({}),
                noteOn: noop,
                noteOff: noop,
                startPadAudition: () => undefined,
                allNotesOff: noop,
                allSoundOff: noop,
                setParam: noop,
                setMode: noop,
                setBypass: noop,
                connect: noop,
                disconnect: noop,
                destroy: noop,
            };
        },
    };
});

registerDeviceEnginePorts();
registerKernelPorts();

type Root = {
    tracks: { selectedTrackId: string | null; tracks: Track[] };
    timeSignatureMap: { changes: Array<{ beat: number; denominator: number; id: string; numerator: number }> };
};

const TRACK_ID = 'crumbs-retirement-track';
const DEVICE_ID = 'crumbs-retirement-device';

let stop: (() => void) | undefined;
let engine: ReturnType<typeof createAudioEngine> | undefined;

afterEach(async () => {
    stop?.();
    stop = undefined;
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

function crumbsDeviceState(filePath: string | null): Track['devices'][number]['deviceState'] {
    return {
        version: 1,
        data: {
            mode: 'quick',
            activeSample:
                filePath === null
                    ? null
                    : {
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
                      },
        },
    };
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

it('waits for the incoming branch stores to project before rehydrating retired Crumbs', async () => {
    fillActionDispatchRegisteredPorts();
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
            port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null };
            parameters = new Map<string, AudioParam>();
            connect = vi.fn();
            disconnect = vi.fn();
        }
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
            crumbs.deviceState = crumbsDeviceState(null);
        },
    });
    projectCrdtToStores();

    stop = initDeviceStateReconciliation();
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

    const sampleNode = engine.getTrackStrip(TRACK_ID)?.deviceNodes[0];
    const rootBeforeSwitch = captureProjectRootIdentity();
    capturedSamples.length = 0;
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

    await new Promise((resolve) => setTimeout(resolve, 50));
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
});
