import { clone } from '@automerge/automerge';
import { waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink, createAudioEngine } from '#/modules/AudioEngine/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';

import { initDeviceStateReconciliation } from '../initDeviceStateReconciliation';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';
import { fillAudioEngineToken } from './fillAudioEngineToken';

// Only the carrier construction is substituted; graph admission and projection are real.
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

type Root = { tracks: { tracks: Track[] } };
let stop: (() => void) | undefined;
let stopProjection: (() => void) | undefined;
let engine: ReturnType<typeof createAudioEngine> | undefined;

afterEach(async () => {
    stop?.();
    stopProjection?.();
    try {
        await engine?.dispose();
    } finally {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        vi.unstubAllGlobals();
    }
});

it('retries a blocked Crumbs slot after an actual same-root change without rebuilding the healthy slot', async () => {
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Crumbs retirement retry');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    configureAudioDeviceRuntimeSink({
        ...createNoopAudioDeviceRuntimeSink(),
        prepareCrumbsDevice: async () => 'ready',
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
    stop = initDeviceStateReconciliation();
    stopProjection = setupProjectionBridge();
    const healthy = createTrack({ id: 'healthy', name: 'Healthy', kind: 'midi', withoutDefaultDevice: true });
    const blocked = createTrack({ id: 'blocked', name: 'Blocked', kind: 'midi', withoutDefaultDevice: true });
    healthy.devices = [
        { id: 'healthy-crumbs', name: 'Crumbs', type: 'builtin-crumbs', bypassed: false, parameterValues: {} },
    ];
    blocked.devices = [
        { id: 'blocked-crumbs', name: 'Crumbs', type: 'builtin-crumbs', bypassed: false, parameterValues: {} },
    ];
    trackStore.set({ tracks: [healthy, blocked], selectedTrackId: null, ghostClips: [] });
    flushAutomergeStorageWrites();
    const healthyAdmission = projectTrackToLiveStrip({ trackId: healthy.id });
    const blockedAdmission = projectTrackToLiveStrip({ trackId: blocked.id });
    expect(healthyAdmission).toMatchObject({ acceptance: 'accepted', application: 'applied' });
    expect(blockedAdmission).toMatchObject({ acceptance: 'accepted', application: 'applied' });
    await waitFor(() => {
        expect(engine?.getTrackStrip('healthy')?.deviceNodes[0]?.crumbsControls?.ready).toBe(true);
        expect(engine?.getTrackStrip('blocked')?.deviceNodes[0]?.crumbsControls?.ready).toBe(true);
    });
    const oldHealthy = engine.getTrackStrip('healthy')?.deviceNodes[0];
    const oldBlocked = engine.getTrackStrip('blocked')?.deviceNodes[0];
    let blockedReady = false;
    const decisions: Array<{ trackId: string | undefined; allowed: boolean }> = [];
    engine.setRuntimeGraphTopologyValidator((nodes) => {
        const trackId = nodes[0]?.id;
        const allowed = blockedReady || trackId !== 'blocked';
        decisions.push({ trackId, allowed });
        return allowed;
    });
    const root = getCrdtDoc<Root>('root');
    if (!root) {
        throw new Error('Expected committed root');
    }
    const oldRoot = captureProjectRootIdentity();
    replaceCrdtDoc({ id: 'root', doc: clone(root) });
    const newRoot = captureProjectRootIdentity();
    expect(newRoot).not.toBe(oldRoot);
    await waitFor(() => expect(engine?.getTrackStrip('healthy')?.deviceNodes[0]).not.toBe(oldHealthy));
    await waitFor(() => expect(engine?.getTrackStrip('healthy')?.deviceNodes[0]?.crumbsControls?.ready).toBe(true));
    await waitFor(() => expect(decisions).toContainEqual({ trackId: 'blocked', allowed: false }));
    expect(decisions).toContainEqual({ trackId: 'healthy', allowed: true });
    const healthyAdmissions = decisions.filter((decision) => decision.trackId === 'healthy').length;
    const rebuiltHealthy = engine.getTrackStrip('healthy')?.deviceNodes[0];
    const inertBlocked = engine.getTrackStrip('blocked')?.deviceNodes[0];
    expect(inertBlocked).not.toBe(oldBlocked);
    expect(inertBlocked?.crumbsControls).toBeUndefined();
    blockedReady = true;
    mutateCrdtDoc<Root>({
        id: 'root',
        changeFn: (doc) => {
            const first = doc.tracks.tracks[0];
            if (!first) {
                throw new Error('Expected healthy track');
            }
            first.name = 'Healthy edited';
        },
    });
    expect(captureProjectRootIdentity()).toBe(newRoot);
    await waitFor(() => expect(trackStore.value?.tracks[0]?.name).toBe('Healthy edited'));
    await waitFor(() => {
        expect(engine?.getTrackStrip('blocked')?.deviceNodes[0]).not.toBe(inertBlocked);
        expect(engine?.getTrackStrip('blocked')?.deviceNodes[0]?.crumbsControls?.ready).toBe(true);
    });
    expect(decisions).toContainEqual({ trackId: 'blocked', allowed: true });
    expect(decisions.filter((decision) => decision.trackId === 'healthy')).toHaveLength(healthyAdmissions);
    expect(engine.getTrackStrip('healthy')?.deviceNodes[0]).toBe(rebuiltHealthy);
});
