/**
 * The native instance follows the device's presence on the project (#4204).
 *
 * Every failure here is silent at the speakers. An instance that is never
 * created leaves the mapper refusing to splice the device, so the strip falls
 * back to Web Audio with no notice. One that is never destroyed leaves the
 * engine holding a sampler for a device that is gone. And a restore that writes
 * the session store commits a document chunk, which marks a project dirty the
 * moment it is opened.
 *
 * The bridge is stubbed — it is IPC — but `crumbsStore` and the persistence
 * subscriber are real, because "the restore does not dirty the project" is a
 * claim about that subscriber and doubling it would prove nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { trackStore, type Track } from '#/modules/Arrangement/stores';

import { CRUMBS_PERSISTED_PARAM_IDS } from '../../../models/CrumbsParameterMap';
import { createCrumbsInstance } from '../../../repositories/crumbsBridge/createCrumbsInstance';
import { crumbsNoteOff } from '../../../repositories/crumbsBridge/crumbsNoteOff';
import { crumbsNoteOn } from '../../../repositories/crumbsBridge/crumbsNoteOn';
import { destroyCrumbsInstance } from '../../../repositories/crumbsBridge/destroyCrumbsInstance';
import { isCrumbsNativeAvailable } from '../../../repositories/crumbsBridge/isCrumbsNativeAvailable';
import { loadSample } from '../../../repositories/crumbsBridge/loadSample';
import { setCrumbsMode } from '../../../repositories/crumbsBridge/setCrumbsMode';
import { setCrumbsParam } from '../../../repositories/crumbsBridge/setCrumbsParam';
import { crumbsEngineAttachmentStore } from '../../../stores/crumbsEngineAttachmentStore';
import { crumbsNativeLifecycleStore } from '../../../stores/crumbsNativeLifecycleStore';
import {
    beginCrumbsParamPreview,
    crumbsStore,
    defaultCrumbsState,
    endCrumbsParamPreview,
    setMode,
} from '../../../stores/crumbsStore';
import { padStore } from '../../../stores/padStore';
import { sliceStore } from '../../../stores/sliceStore';
import { acquireCrumbsTelemetry } from '../../acquireCrumbsTelemetry';
import { commitCrumbsDeviceState } from '../../commitCrumbsDeviceState';
import { configureCrumbsSampleProjectAccess } from '../../configureCrumbsSampleProjectAccess';
import { initCrumbsDeviceStatePersistence } from '../../initCrumbsDeviceStatePersistence';
import { loadSampleFromPath } from '../../loadSample';
import * as recordingSync from '../../recording/syncCrumbsRecordingState';
import { retireCrumbsProjectSessions } from '../../retireCrumbsProjectSessions';
import { triggerPadOn } from '../../triggerPad/triggerPadOn';
import { ensureCrumbsInstanceFromProject } from '../ensureCrumbsInstanceFromProject';
import { markCrumbsEngineAttached } from '../markCrumbsEngineAttached';
import { retractEveryCrumbsEngineAttachment } from '../retractEveryCrumbsEngineAttachment';
import { syncCrumbsNativeInstances } from '../syncCrumbsNativeInstances';

import type { CrumbsLoadResult } from '../../../models/CrumbsTypes';

const whenProjectLoadsSettledMock = vi.hoisted(() => vi.fn<() => Promise<void>>());
const projectStoreProjectionListeners = vi.hoisted(() => new Set<() => void>());

vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    whenProjectLoadsSettled: whenProjectLoadsSettledMock,
    subscribeToProjectStoreProjections: (listener: () => void) => {
        projectStoreProjectionListeners.add(listener);
        return () => {
            projectStoreProjectionListeners.delete(listener);
        };
    },
}));

vi.mock('../../../repositories/crumbsBridge/crumbsNoteOn', () => ({
    crumbsNoteOn: vi.fn(),
}));
vi.mock('../../../repositories/crumbsBridge/crumbsNoteOff', () => ({
    crumbsNoteOff: vi.fn(),
}));
vi.mock('../../triggerPad/resolveCrumbsPadControls', () => ({
    resolveCrumbsPadControls: () => null,
}));
vi.mock('../../../repositories/crumbsBridge/createCrumbsInstance', () => ({
    createCrumbsInstance: vi.fn(async () => ({ attached: true })),
}));
vi.mock('../../../repositories/crumbsBridge/destroyCrumbsInstance', () => ({
    destroyCrumbsInstance: vi.fn(async () => undefined),
}));
vi.mock('../../../repositories/crumbsBridge/isCrumbsNativeAvailable', () => ({
    isCrumbsNativeAvailable: vi.fn(() => true),
}));
vi.mock('../../../repositories/crumbsBridge/loadSample', () => ({
    loadSample: vi.fn(),
}));
vi.mock('../../../repositories/crumbsBridge/setCrumbsMode', () => ({
    setCrumbsMode: vi.fn(),
}));
vi.mock('../../../repositories/crumbsBridge/setCrumbsParam', () => ({
    setCrumbsParam: vi.fn(async () => undefined),
}));
vi.mock('../../commitCrumbsDeviceState', () => ({
    commitCrumbsDeviceState: vi.fn(),
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const noteOnMock = vi.mocked(crumbsNoteOn);
const noteOffMock = vi.mocked(crumbsNoteOff);
const createMock = vi.mocked(createCrumbsInstance);
const destroyMock = vi.mocked(destroyCrumbsInstance);
const nativeAvailableMock = vi.mocked(isCrumbsNativeAvailable);
const loadSampleMock = vi.mocked(loadSample);
const setModeMock = vi.mocked(setCrumbsMode);
const setParamMock = vi.mocked(setCrumbsParam);
const commitMock = vi.mocked(commitCrumbsDeviceState);

const DEVICE = 'd-crumbs';
const SAVED_PATH = '/loops/break.wav';

/**
 * What `load_sample` answers. The sample id is the fresh instance's own
 * counter's, deliberately unlike the saved one, because the restore writing it
 * back is the failure this file is here to catch.
 */
function loadedSample(): CrumbsLoadResult {
    return {
        sampleId: 7,
        sampleRate: 48_000,
        channels: 2,
        frameCount: 96_000,
        durationSecs: 2,
        detectedRoot: 60,
        detectedBpm: 128,
        category: 'percussive',
        decodeWarningCount: 0,
        decodeWarnings: [],
    };
}

const savedChunk = {
    version: 1,
    data: {
        mode: 'drum',
        activeSample: {
            sampleId: 3,
            sampleRate: 48_000,
            channels: 2,
            frameCount: 96_000,
            durationSecs: 2,
            detectedRoot: 60,
            detectedBpm: 128,
            category: 'percussive',
            filePath: SAVED_PATH,
            fileName: 'break.wav',
        },
    },
};

/** A project holding one Crumbs device, optionally carrying a saved sample. */
function projectWithCrumbs(
    options: {
        saved?: boolean;
        modeOnly?: boolean;
        masterGain?: number;
        parameterValues?: Record<string, unknown>;
    } = {}
): void {
    const parameterValues =
        options.parameterValues ??
        (options.masterGain === undefined ? {} : { masterGain: options.masterGain });
    const bare = {
        id: DEVICE,
        name: 'Crumbs',
        type: 'builtin-crumbs',
        bypassed: false,
        parameterValues,
    };
    const deviceState = options.modeOnly ? { version: 1, data: { mode: 'drum' } } : savedChunk;
    const device = options.saved || options.modeOnly ? { ...bare, deviceState } : bare;
    trackStore.set({
        tracks: [{ id: 'track-1', name: 'Sampler', devices: [device] } as unknown as Track],
        selectedTrackId: null,
        ghostClips: [],
    });
}

function emptyProject(): void {
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
}

/** Drain the per-device chain, which is queued round trips rather than timers. */
async function settle(): Promise<void> {
    for (let turn = 0; turn < 8; turn += 1) {
        await Promise.resolve();
    }
}

function finishProjectProjection(): void {
    for (const listener of [...projectStoreProjectionListeners]) {
        listener();
    }
}

let stop: (() => void) | undefined;
let stopPersistence: (() => void) | undefined;

beforeEach(() => {
    crumbsStore.set({});
    padStore.set({});
    sliceStore.set({});
    crumbsEngineAttachmentStore.set(new Set<string>());
    crumbsNativeLifecycleStore.set({});
    trackStore.set(null);
    noteOnMock.mockReset();
    noteOnMock.mockResolvedValue(42);
    noteOffMock.mockReset();
    noteOffMock.mockResolvedValue(undefined);
    createMock.mockReset();
    createMock.mockResolvedValue({ attached: true });
    destroyMock.mockReset();
    destroyMock.mockResolvedValue(undefined);
    loadSampleMock.mockReset();
    loadSampleMock.mockResolvedValue(loadedSample());
    nativeAvailableMock.mockReset();
    nativeAvailableMock.mockReturnValue(true);
    setModeMock.mockReset();
    setModeMock.mockResolvedValue(undefined);
    setParamMock.mockReset();
    setParamMock.mockResolvedValue(undefined);
    commitMock.mockReset();
    whenProjectLoadsSettledMock.mockReset();
    whenProjectLoadsSettledMock.mockResolvedValue(undefined);
    projectStoreProjectionListeners.clear();
});

afterEach(() => {
    stop?.();
    stop = undefined;
    stopPersistence?.();
    stopPersistence = undefined;
    trackStore.set(null);
});

describe('syncCrumbsNativeInstances', () => {
    it('does not reattach a retired held instance from a bare-ID graph report', async () => {
        const pending = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValueOnce(pending.promise);
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await settle();
        retireCrumbsProjectSessions();
        // Boundary simulation: graph attachment reports currently carry only this id.
        markCrumbsEngineAttached({ instanceId: DEVICE });
        const attachedAfterRetirement = crumbsEngineAttachmentStore.value?.has(DEVICE);
        pending.resolve({ attached: true });
        await settle();
        expect(attachedAfterRetirement).toBe(false);
    });

    it('keeps a successor sample request until its carrier is created', async () => {
        const destroy = Promise.withResolvers<void>();
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        let successorCreated = false;
        try {
            createMock.mockImplementation(async () => {
                if (destroyMock.mock.calls.length > 0) {
                    successorCreated = true;
                }
                return { attached: true };
            });
            destroyMock.mockReturnValueOnce(destroy.promise);
            loadSampleMock.mockImplementation(async () => {
                if (!successorCreated) {
                    throw new Error('Successor carrier not created');
                }
                return { ...loadedSample(), sampleId: 23 };
            });
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs();
            await settle();
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            ensureCrumbsInstanceFromProject(DEVICE);
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav').then(
                () => null,
                (error: unknown) => error
            );
            await settle();
            const callsBeforeCreate = loadSampleMock.mock.calls.length;
            destroy.resolve();
            await settle();
            const error = await request;
            expect(callsBeforeCreate).toBe(0);
            expect(error).toBeNull();
            expect(loadSampleMock).toHaveBeenCalledWith(DEVICE, '/samples/b.wav');
            expect(crumbsStore.value?.[DEVICE]?.activeSample).toMatchObject({
                filePath: '/samples/b.wav',
                sampleId: 23,
            });
        } finally {
            destroy.resolve();
            disposeAccess();
        }
    });

    it('settles a waiting successor load without dispatch when destroy and replacement create fail', async () => {
        const destroy = Promise.withResolvers<void>();
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs();
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            destroyMock.mockReturnValueOnce(destroy.promise);
            createMock.mockRejectedValueOnce(new Error('already exists'));
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            ensureCrumbsInstanceFromProject(DEVICE);
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav');
            await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
            destroy.reject(new Error('destroy refused'));
            await request;
            expect(loadSampleMock).not.toHaveBeenCalled();
            expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('failed');
        } finally {
            destroy.resolve();
            disposeAccess();
        }
    });

    it('opens and loads an independent device while another destroy is held', async () => {
        const destroy = Promise.withResolvers<void>();
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        const other = 'independent-crumbs';
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs();
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            destroyMock.mockReturnValueOnce(destroy.promise);
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            const current = trackStore.value;
            const track = current?.tracks[0];
            const original = track?.devices[0];
            if (!current || !track || !original) {
                throw new Error('Expected the project fixture');
            }
            trackStore.set({ ...current, tracks: [{ ...track, devices: [original, { ...original, id: other }] }] });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[other]).toBe('bound'));
            await loadSampleFromPath(other, '/samples/independent.wav');
            expect(loadSampleMock).toHaveBeenCalledWith(other, '/samples/independent.wav');
            expect(crumbsStore.value?.[other]?.activeSample?.filePath).toBe('/samples/independent.wav');
            expect(createMock.mock.calls.filter(([id]) => id === DEVICE)).toHaveLength(1);
        } finally {
            destroy.resolve();
            disposeAccess();
        }
    });

    it('cancels a waiting sample when a later project replaces its owner', async () => {
        let owner = 1;
        const disposeAccess = configureCrumbsSampleProjectAccess(() => owner);
        const destroy = Promise.withResolvers<void>();
        try {
            destroyMock.mockReturnValueOnce(destroy.promise);
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs();
            await vi.waitFor(() => expect(createMock).toHaveBeenCalledOnce());
            owner = 2;
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            ensureCrumbsInstanceFromProject(DEVICE);
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav');
            owner = 3;
            retireCrumbsProjectSessions();
            await request;
            expect(loadSampleMock).not.toHaveBeenCalled();
        } finally {
            destroy.resolve();
            disposeAccess();
        }
    });

    it('cancels a waiting sample when another retirement starts before the successor projects', async () => {
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs({ modeOnly: true });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            retireCrumbsProjectSessions();
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav');
            retireCrumbsProjectSessions();
            await request;
            expect(loadSampleMock).not.toHaveBeenCalled();
        } finally {
            disposeAccess();
        }
    });

    it('cancels a waiting sample when the sync is disposed before the successor projects', async () => {
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs({ modeOnly: true });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            retireCrumbsProjectSessions();
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav');
            stop();
            stop = undefined;
            await request;
            expect(loadSampleMock).not.toHaveBeenCalled();
        } finally {
            disposeAccess();
        }
    });

    it('marks the successor session loading while the requested sample decodes', async () => {
        const decode = Promise.withResolvers<CrumbsLoadResult>();
        loadSampleMock.mockReturnValueOnce(decode.promise);
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs({ modeOnly: true });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            retireCrumbsProjectSessions();
            projectWithCrumbs({ modeOnly: true });
            finishProjectProjection();
            const request = loadSampleFromPath(DEVICE, '/samples/b.wav');
            await vi.waitFor(() => expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, '/samples/b.wav'));
            expect(crumbsStore.value?.[DEVICE]?.isLoading).toBe(true);
            decode.resolve(loadedSample());
            await request;
            expect(crumbsStore.value?.[DEVICE]?.isLoading).toBe(false);
        } finally {
            decode.resolve(loadedSample());
            disposeAccess();
        }
    });

    it('only dispatches the latest sample requested while the successor opens', async () => {
        const disposeAccess = configureCrumbsSampleProjectAccess(() => 2);
        const destroy = Promise.withResolvers<void>();
        try {
            destroyMock.mockReturnValueOnce(destroy.promise);
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs();
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            ensureCrumbsInstanceFromProject(DEVICE);
            const first = loadSampleFromPath(DEVICE, '/samples/b.wav');
            const latest = loadSampleFromPath(DEVICE, '/samples/c.wav');
            destroy.resolve();
            await Promise.all([first, latest]);
            expect(loadSampleMock).not.toHaveBeenCalledWith(DEVICE, '/samples/b.wav');
            expect(loadSampleMock).toHaveBeenCalledWith(DEVICE, '/samples/c.wav');
            expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe('/samples/c.wav');
        } finally {
            destroy.resolve();
            disposeAccess();
        }
    });

    it('accepts a graph report after a fresh successor is created dormant', async () => {
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        createMock.mockResolvedValueOnce({ attached: false });
        retireCrumbsProjectSessions();
        projectWithCrumbs();
        finishProjectProjection();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(false);
        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(true);
    });

    it('releases an absent device hold after its native destroy succeeds', async () => {
        const destroy = Promise.withResolvers<void>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        destroyMock.mockReturnValueOnce(destroy.promise);
        retireCrumbsProjectSessions();
        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(false);
        await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
        destroy.resolve();
        await destroy.promise;
        await settle();
        // Boundary witness of hold release; this simulated report is not evidence of a native attach.
        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(true);
    });

    it('retains the retirement hold after a delayed destroy while the successor create is pending', async () => {
        const destroy = Promise.withResolvers<void>();
        const create = Promise.withResolvers<{ attached: boolean }>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        destroyMock.mockReturnValueOnce(destroy.promise);
        createMock.mockReturnValueOnce(create.promise);
        retireCrumbsProjectSessions();
        projectWithCrumbs();
        finishProjectProjection();

        await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
        destroy.resolve();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));

        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).not.toBe('bound');

        create.resolve({ attached: true });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set([DEVICE]));
    });

    it('retires a held create before creating the successor', async () => {
        const pending = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValueOnce(pending.promise);
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await settle();
        retireCrumbsProjectSessions();
        projectWithCrumbs();
        finishProjectProjection();
        pending.resolve({ attached: true });
        await settle();
        expect(destroyMock).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(createMock).toHaveBeenCalledTimes(2);
        expect(destroyMock.mock.invocationCallOrder[0]).toBeLessThan(createMock.mock.invocationCallOrder[1] ?? 0);
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set([DEVICE]));
    });

    it('does not adopt A after an undispatched B retires and A destruction fails', async () => {
        const destroy = Promise.withResolvers<void>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        destroyMock.mockReturnValueOnce(destroy.promise);
        createMock.mockRejectedValueOnce(new Error('already exists'));
        try {
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
            expect(createMock).toHaveBeenCalledTimes(1);
            retireCrumbsProjectSessions();
            projectWithCrumbs();
            finishProjectProjection();
            await settle();
            expect(createMock).toHaveBeenCalledTimes(1);
            destroy.reject(new Error('destroy refused'));
            await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
            await settle();
            expect(destroyMock).toHaveBeenCalledOnce();
            expect(destroyMock.mock.invocationCallOrder[0]).toBeLessThan(createMock.mock.invocationCallOrder[1] ?? 0);
            markCrumbsEngineAttached({ instanceId: DEVICE });
            expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
            expect(crumbsNativeLifecycleStore.value?.[DEVICE]).not.toBe('bound');
        } finally {
            destroy.resolve();
        }
    });

    it('does not adopt a duplicate after retired destruction fails', async () => {
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await settle();
        destroyMock.mockRejectedValueOnce(new Error('destroy refused'));
        createMock.mockRejectedValueOnce(new Error('already exists'));
        retireCrumbsProjectSessions();
        projectWithCrumbs();
        finishProjectProjection();
        await settle();
        expect(destroyMock).toHaveBeenCalledOnce();
        expect(createMock).toHaveBeenCalledTimes(2);
        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).not.toBe('bound');
    });

    it('keeps a retired device down until the incoming project projection', async () => {
        const destroy = Promise.withResolvers<void>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        destroyMock.mockReturnValueOnce(destroy.promise);
        retireCrumbsProjectSessions();
        await settle();

        expect(createMock).toHaveBeenCalledOnce();
        expect(destroyMock).toHaveBeenCalledOnce();
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();

        finishProjectProjection();
        await settle();
        expect(createMock).toHaveBeenCalledOnce();

        destroy.resolve();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(destroyMock.mock.invocationCallOrder[0]).toBeLessThan(createMock.mock.invocationCallOrder[1] ?? 0);
    });

    it('holds a closing carrier through a failed retirement destroy and refuses a duplicate successor', async () => {
        const destroy = Promise.withResolvers<void>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        destroyMock.mockReturnValueOnce(destroy.promise);
        createMock.mockRejectedValueOnce(new Error("Crumbs instance 'd-crumbs' already exists"));

        emptyProject();
        retireCrumbsProjectSessions();
        projectWithCrumbs();
        finishProjectProjection();

        await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
        destroy.reject(new Error('destroy refused'));
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
        await settle();

        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).not.toBe('bound');
    });

    it('retains a failed close hold before retirement and refuses a duplicate successor', async () => {
        const destroy = Promise.withResolvers<void>();
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        destroyMock.mockReturnValueOnce(destroy.promise);
        emptyProject();
        await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledOnce());
        destroy.reject(new Error('destroy refused'));
        await settle();

        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());

        createMock.mockRejectedValueOnce(new Error("Crumbs instance 'd-crumbs' already exists"));
        retireCrumbsProjectSessions();
        projectWithCrumbs({ saved: true });
        finishProjectProjection();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
        await settle();

        markCrumbsEngineAttached({ instanceId: DEVICE });
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('failed');
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();
        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    it('keeps browser Crumbs state retired until the incoming project projection', async () => {
        nativeAvailableMock.mockReturnValue(false);
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs({ saved: true });
        await settle();

        expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe(SAVED_PATH);
        expect(createMock).not.toHaveBeenCalled();

        retireCrumbsProjectSessions();
        await settle();

        ensureCrumbsInstanceFromProject(DEVICE);
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();
        expect(padStore.value?.[DEVICE]).toBeUndefined();
        expect(sliceStore.value?.[DEVICE]).toBeUndefined();
        expect(createMock).not.toHaveBeenCalled();

        finishProjectProjection();
        await settle();

        expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe(SAVED_PATH);
        expect(padStore.value?.[DEVICE]).toBeDefined();
        expect(sliceStore.value?.[DEVICE]).toBeDefined();
        expect(createMock).not.toHaveBeenCalled();
    });

    it('waits for project loads after the incoming projection and rebuilds once for repeated retirement', async () => {
        const gate = Promise.withResolvers<void>();
        whenProjectLoadsSettledMock.mockReturnValue(gate.promise);
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        retireCrumbsProjectSessions();
        retireCrumbsProjectSessions();
        finishProjectProjection();
        await settle();

        expect(createMock).toHaveBeenCalledOnce();
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();

        gate.resolve();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        await settle();

        expect(createMock).toHaveBeenCalledTimes(2);
    });

    it('stops a pending post-projection Crumbs rebuild when the sync is disposed', async () => {
        const gate = Promise.withResolvers<void>();
        whenProjectLoadsSettledMock.mockReturnValue(gate.promise);
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        retireCrumbsProjectSessions();
        finishProjectProjection();
        stop();
        stop = undefined;
        gate.resolve();
        await settle();

        expect(createMock).toHaveBeenCalledOnce();
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();
    });

    it('creates the instance when the device appears and marks the mirror from the result', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(createMock).toHaveBeenCalledExactlyOnceWith(DEVICE);
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set([DEVICE]));
        expect(crumbsStore.value?.[DEVICE]).toBeDefined();
        expect(padStore.value?.[DEVICE]).toBeDefined();
        expect(sliceStore.value?.[DEVICE]).toBeDefined();
    });

    // A create that found no running engine answers `attached: false`: the
    // instance is dormant, its writes park, and the next graph batch attaches
    // it. Marking it here would build a topology naming an instance the engine
    // does not hold, which the mapper refuses whole.
    it('leaves the mirror empty for a dormant instance', async () => {
        createMock.mockResolvedValue({ attached: false });
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(createMock).toHaveBeenCalledExactlyOnceWith(DEVICE);
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
    });

    it('restores the saved mode before loading the sample into the fresh instance', async () => {
        const { promise: pendingMode, resolve: finishMode } = Promise.withResolvers<void>();
        setModeMock.mockReturnValue(pendingMode);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));
        expect(loadSampleMock).not.toHaveBeenCalled();

        finishMode();
        await vi.waitFor(() => expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH));
    });

    it('restores a dormant sampler mode without a saved sample', async () => {
        createMock.mockResolvedValue({ attached: false });
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ modeOnly: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));

        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    it('uses the current mode when it changes during native creation', async () => {
        const { promise: pendingCreate, resolve: finishCreate } = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValue(pendingCreate);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledExactlyOnceWith(DEVICE));
        setMode(DEVICE, 'slice');
        finishCreate({ attached: true });

        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'slice'));
    });

    it('reapplies Quick if the mode changed and returned to Quick during creation', async () => {
        const { promise: pendingCreate, resolve: finishCreate } = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValue(pendingCreate);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledExactlyOnceWith(DEVICE));
        setMode(DEVICE, 'slice');
        setMode(DEVICE, 'quick');
        finishCreate({ attached: true });

        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'quick');
        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    it('blocks pad audition until the saved mode and sample are restored', async () => {
        const { promise: pendingMode, resolve: finishMode } = Promise.withResolvers<void>();
        const { promise: pendingLoad, resolve: finishLoad } = Promise.withResolvers<CrumbsLoadResult>();
        setModeMock.mockReturnValue(pendingMode);
        loadSampleMock.mockReturnValue(pendingLoad);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(true);
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');
        expect(triggerPadOn(DEVICE, 0)).toBeUndefined();
        expect(noteOnMock).not.toHaveBeenCalled();

        finishMode();
        await vi.waitFor(() => expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH));
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');
        expect(triggerPadOn(DEVICE, 0)).toBeUndefined();
        expect(noteOnMock).not.toHaveBeenCalled();

        finishLoad(loadedSample());
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        const release = triggerPadOn(DEVICE, 0);
        expect(release).toBeTypeOf('function');
        expect(noteOnMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 36, 100);
        release?.();
        await vi.waitFor(() => expect(noteOffMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 42));
    });

    it('waits for mode changes during mode restore and sample decode before binding', async () => {
        const { promise: pendingMode, resolve: finishMode } = Promise.withResolvers<void>();
        const { promise: pendingLoad, resolve: finishLoad } = Promise.withResolvers<CrumbsLoadResult>();
        const { promise: pendingNextMode, resolve: finishNextMode } = Promise.withResolvers<void>();
        const { promise: pendingFinalMode, resolve: finishFinalMode } = Promise.withResolvers<void>();
        setModeMock
            .mockReturnValueOnce(pendingMode)
            .mockReturnValueOnce(pendingNextMode)
            .mockReturnValueOnce(pendingFinalMode);
        loadSampleMock.mockReturnValue(pendingLoad);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));
        setMode(DEVICE, 'slice');
        finishMode();
        await vi.waitFor(() => expect(setModeMock).toHaveBeenNthCalledWith(2, DEVICE, 'slice'));
        expect(loadSampleMock).not.toHaveBeenCalled();
        finishNextMode();
        await vi.waitFor(() => expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH));

        setMode(DEVICE, 'warp');
        setMode(DEVICE, 'slice');
        finishLoad(loadedSample());
        await vi.waitFor(() => expect(setModeMock).toHaveBeenNthCalledWith(3, DEVICE, 'slice'));
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');
        finishFinalMode();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(loadSampleMock).toHaveBeenCalledTimes(1);
    });

    it('restores a newer mode after a superseded request is refused', async () => {
        const { promise: pendingOldMode, reject: refuseOldMode } = Promise.withResolvers<void>();
        setModeMock.mockReturnValueOnce(pendingOldMode);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));
        setMode(DEVICE, 'slice');
        refuseOldMode(new Error('old mode unavailable'));

        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(setModeMock).toHaveBeenNthCalledWith(2, DEVICE, 'slice');
        expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH);
    });

    it('keeps saved state clean and blocks audition when native mode restoration fails', async () => {
        setModeMock.mockRejectedValue(new Error('mode unavailable'));
        stopPersistence = initCrumbsDeviceStatePersistence();
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('restore-failed'));

        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(true);
        expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum');
        expect(loadSampleMock).not.toHaveBeenCalled();
        expect(triggerPadOn(DEVICE, 0)).toBeUndefined();
        expect(noteOnMock).not.toHaveBeenCalled();
        expect(commitMock).not.toHaveBeenCalled();
        expect(crumbsStore.value?.[DEVICE]?.mode).toBe('drum');
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.sampleId).toBe(3);
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe(SAVED_PATH);
    });

    it('keeps the configured sampler usable after a missing asset without writing project state', async () => {
        loadSampleMock.mockRejectedValue(new Error('sample unavailable'));
        stopPersistence = initCrumbsDeviceStatePersistence();
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH);
        expect(commitMock).not.toHaveBeenCalled();
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe(SAVED_PATH);
    });

    it('binds a new empty Quick sampler without writing its native default', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(setModeMock).not.toHaveBeenCalled();
        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    // The restore must leave the device's `playbackKey` — mode, file path,
    // sample id — exactly as the document holds it. `load_sample` selects the
    // sample inside the instance on its own, so a store write here would buy
    // nothing and cost a committed chunk on a project the musician only opened.
    it('leaves the project clean: the restore commits no device-state chunk', async () => {
        stopPersistence = initCrumbsDeviceStatePersistence();
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(loadSampleMock).toHaveBeenCalledExactlyOnceWith(DEVICE, SAVED_PATH));
        expect(commitMock).not.toHaveBeenCalled();
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.sampleId).toBe(3);
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.filePath).toBe(SAVED_PATH);
    });

    it('destroys the instance and retracts the mirror when the device leaves the project', async () => {
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        emptyProject();
        await settle();

        expect(destroyMock).toHaveBeenCalledExactlyOnceWith(DEVICE);
        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();
        expect(padStore.value?.[DEVICE]).toBeUndefined();
        expect(sliceStore.value?.[DEVICE]).toBeUndefined();
    });

    it('preserves a Web successor when an earlier native close settles late', async () => {
        const detached = Promise.withResolvers<void>();
        const original = recordingSync.syncCrumbsRecordingState;
        const detach = vi.spyOn(recordingSync, 'syncCrumbsRecordingState').mockImplementation((id, operation) => {
            if (operation === 'detach') {
                return detached.promise;
            }
            return original(id, operation);
        });
        try {
            stop = syncCrumbsNativeInstances();
            projectWithCrumbs({ masterGain: 0.25 });
            await vi.waitFor(() => expect(createMock).toHaveBeenCalledWith(DEVICE));
            await settle();
            expect(crumbsStore.value?.[DEVICE]?.masterGain).toBe(0.25);
            const old = acquireCrumbsTelemetry(DEVICE);
            old.promote();
            const pending = acquireCrumbsTelemetry(DEVICE);

            emptyProject();
            await vi.waitFor(() => expect(detach).toHaveBeenCalledWith(DEVICE, 'detach'));
            projectWithCrumbs({ saved: true, masterGain: 0.75 });
            ensureCrumbsInstanceFromProject(DEVICE);
            const restored = crumbsStore.value?.[DEVICE];
            expect(restored?.activeSample).toEqual(savedChunk.data.activeSample);
            const successor = acquireCrumbsTelemetry(DEVICE);
            expect(successor.promote()).toBe(true);
            successor.publish({ activeVoices: 2 });
            expect(pending.promote()).toBe(false);

            detached.resolve();
            await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledWith(DEVICE));
            old.release();
            expect(successor.isCurrent()).toBe(true);
            expect(crumbsStore.value?.[DEVICE]?.activeVoices).toBe(2);
            expect(crumbsStore.value?.[DEVICE]?.masterGain).toBe(0.75);
        } finally {
            detached.resolve();
            detach.mockRestore();
        }
    });

    // An undo or a track delete can remove the device while the create is still
    // in flight. Unserialised, the destroy would reach the native side first
    // and the create would leave an instance behind for a device that is gone.
    it('still destroys an instance whose removal landed before the create resolved', async () => {
        const { promise: pendingCreate, resolve: finishCreate } = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValue(pendingCreate);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await vi.waitFor(() => expect(createMock).toHaveBeenCalledExactlyOnceWith(DEVICE));
        emptyProject();

        expect(destroyMock).not.toHaveBeenCalled();

        finishCreate({ attached: true });
        await vi.waitFor(() => expect(destroyMock).toHaveBeenCalledExactlyOnceWith(DEVICE));

        expect(crumbsEngineAttachmentStore.value).toEqual(new Set());
    });

    // A duplicate id is not a failure: something else already bound it, and the
    // instance the device needs exists. Rolling the stores back for it would
    // strip a live panel of its state.
    it('keeps the instance state when the create is refused as a duplicate', async () => {
        createMock.mockRejectedValue(new Error("Crumbs instance 'd-crumbs' already exists"));
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(crumbsStore.value?.[DEVICE]).toBeDefined();
        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    it('rolls the instance state back when the create genuinely fails', async () => {
        createMock.mockRejectedValue(new Error('engine boot failed'));
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await settle();

        expect(crumbsStore.value?.[DEVICE]).toBeUndefined();
        expect(padStore.value?.[DEVICE]).toBeUndefined();
        expect(sliceStore.value?.[DEVICE]).toBeUndefined();
        expect(loadSampleMock).not.toHaveBeenCalled();
    });

    // The lifecycle state is the panel's only honest witness on a native build:
    // instance state says nothing, because a panel mount re-seeds it from
    // project truth whether or not an instance was ever created.
    it('records the create in flight before the round trip answers', async () => {
        const { promise: pendingCreate, resolve: finishCreate } = Promise.withResolvers<{ attached: boolean }>();
        createMock.mockReturnValue(pendingCreate);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');

        finishCreate({ attached: true });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
    });

    it('records a dormant instance as bound, because it still takes the writes', async () => {
        createMock.mockResolvedValue({ attached: false });
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound');
    });

    it('reapplies the saved mode before binding a surviving native instance without reloading its sample', async () => {
        const { promise: pendingMode, resolve: finishMode } = Promise.withResolvers<void>();
        createMock.mockRejectedValue(new Error("Crumbs instance 'd-crumbs' already exists"));
        setModeMock.mockReturnValue(pendingMode);
        stopPersistence = initCrumbsDeviceStatePersistence();
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true });
        await vi.waitFor(() => expect(setModeMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'drum'));
        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');

        finishMode();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(loadSampleMock).not.toHaveBeenCalled();
        expect(commitMock).not.toHaveBeenCalled();
        expect(crumbsStore.value?.[DEVICE]?.activeSample?.sampleId).toBe(3);
    });

    it('records a rolled-back create as failed', async () => {
        createMock.mockRejectedValue(new Error('engine boot failed'));
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('failed');
    });

    it('forgets the lifecycle state with the instance, rather than leaving a stale one', async () => {
        stop = syncCrumbsNativeInstances();
        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        emptyProject();
        await settle();

        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBeUndefined();
    });

    it('creates nothing on a build with no native runtime', async () => {
        nativeAvailableMock.mockReturnValue(false);
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();

        expect(createMock).not.toHaveBeenCalled();
    });

    it('creates one instance per device, not one per project notification', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await settle();
        projectWithCrumbs();
        await settle();

        expect(createMock).toHaveBeenCalledTimes(1);
    });

    it('pushes saved parameters and project defaults after mode and sample restore and before binding without dirtying the project', async () => {
        const events: string[] = [];
        const paramGate = Promise.withResolvers<void>();
        setModeMock.mockImplementation(async () => {
            events.push('setCrumbsMode');
        });
        loadSampleMock.mockImplementation(async () => {
            events.push('loadSample');
            return loadedSample();
        });
        setParamMock.mockImplementation(async (_id, param, value) => {
            events.push(`setCrumbsParam:${param}=${String(value)}`);
            await paramGate.promise;
        });

        stopPersistence = initCrumbsDeviceStatePersistence();
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ saved: true, parameterValues: { filterCutoff: 300, stackCount: 3.9 } });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(CRUMBS_PERSISTED_PARAM_IDS.length));

        expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('creating');
        expect(events[0]).toBe('setCrumbsMode');
        expect(events[1]).toBe('loadSample');
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'filterCutoff', 300);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'masterGain', defaultCrumbsState.masterGain);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'stackCount', 3);

        paramGate.resolve();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(commitMock).not.toHaveBeenCalled();
    });

    it('pushes project defaults including masterGain for an untouched Quick sampler', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs();
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(setModeMock).not.toHaveBeenCalled();
        expect(loadSampleMock).not.toHaveBeenCalled();
        expect(setParamMock).toHaveBeenCalledTimes(CRUMBS_PERSISTED_PARAM_IDS.length);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'masterGain', 0.8);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'filterCutoff', 20000);
    });

    it('pushes only changed parameters on subsequent trackStore updates and restores defaults when keys are removed', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        setParamMock.mockClear();

        projectWithCrumbs({ parameterValues: { filterCutoff: 20000 } });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(1));
        expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 20000);

        setParamMock.mockClear();
        projectWithCrumbs({ parameterValues: { filterCutoff: 500 } });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 500));

        setParamMock.mockClear();
        projectWithCrumbs({ parameterValues: {} });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(1));
        expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', defaultCrumbsState.filterCutoff);
    });

    it('skips previewing parameters during trackStore updates until preview ends', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ parameterValues: { filterCutoff: 300, masterGain: 0.8 } });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        setParamMock.mockClear();

        beginCrumbsParamPreview(DEVICE, 'filterCutoff');
        try {
            projectWithCrumbs({ parameterValues: { filterCutoff: 900, masterGain: 0.5 } });
            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(1));
            expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'masterGain', 0.5);

            setParamMock.mockClear();
            endCrumbsParamPreview(DEVICE, 'filterCutoff');
            projectWithCrumbs({ parameterValues: { filterCutoff: 900, masterGain: 0.5 } });
            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(1));
            expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 900);
        } finally {
            endCrumbsParamPreview(DEVICE, 'filterCutoff');
        }
    });

    it('resends all saved and default parameters after engine retirement and re-attachment', async () => {
        stop = syncCrumbsNativeInstances();

        projectWithCrumbs({ parameterValues: { filterCutoff: 450 } });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(true);
        setParamMock.mockClear();

        retractEveryCrumbsEngineAttachment();
        expect(crumbsEngineAttachmentStore.value?.has(DEVICE)).toBe(false);
        expect(setParamMock).not.toHaveBeenCalled();

        markCrumbsEngineAttached({ instanceId: DEVICE });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(CRUMBS_PERSISTED_PARAM_IDS.length));
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'filterCutoff', 450);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'masterGain', 0.8);
    });

    it('logs a warning on partial parameter rejection, still binds, and retries the failed parameter on next sync', async () => {
        const warnSpy = vi.mocked(logger.warn);
        warnSpy.mockClear();
        setParamMock.mockImplementation(async (_id, param) => {
            if (param === 'filterCutoff') {
                throw new Error('param write refused');
            }
        });

        stop = syncCrumbsNativeInstances();
        projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining('could not set native parameter "filterCutoff" for d-crumbs')
        );

        setParamMock.mockClear();
        setParamMock.mockResolvedValue(undefined);
        projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
        await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(1));
        expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 300);
    });

    it('pushes saved and default parameters after mode restore when adopting a duplicate instance', async () => {
        const events: string[] = [];
        createMock.mockRejectedValueOnce(new Error("Crumbs instance 'd-crumbs' already exists"));
        setModeMock.mockImplementation(async () => {
            events.push('setCrumbsMode');
        });
        setParamMock.mockImplementation(async (_id, param) => {
            events.push(`setCrumbsParam:${param}`);
        });

        stop = syncCrumbsNativeInstances();
        projectWithCrumbs({ saved: true, parameterValues: { filterCutoff: 600 } });
        await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));

        expect(events[0]).toBe('setCrumbsMode');
        expect(loadSampleMock).not.toHaveBeenCalled();
        expect(setParamMock).toHaveBeenCalledTimes(CRUMBS_PERSISTED_PARAM_IDS.length);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'filterCutoff', 600);
        expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'masterGain', 0.8);
    });

    it('ignores a late parameter sync resolution after engine detach and resends all parameters on re-attach', async () => {
        const inFlight = Promise.withResolvers<void>();
        try {
            stop = syncCrumbsNativeInstances();

            projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            setParamMock.mockClear();

            setParamMock.mockImplementationOnce(async () => inFlight.promise);
            projectWithCrumbs({ parameterValues: { filterCutoff: 450 } });
            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 450));

            retractEveryCrumbsEngineAttachment();
            setParamMock.mockClear();
            setParamMock.mockResolvedValue(undefined);

            inFlight.resolve();

            markCrumbsEngineAttached({ instanceId: DEVICE });
            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(CRUMBS_PERSISTED_PARAM_IDS.length));
            expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'filterCutoff', 450);
            expect(setParamMock).toHaveBeenCalledWith(DEVICE, 'masterGain', 0.8);
        } finally {
            inFlight.resolve();
        }
    });

    it('pushes a follow-up sync when a parameter reverts to its prior value while an update is in flight', async () => {
        const pending450 = Promise.withResolvers<void>();
        try {
            stop = syncCrumbsNativeInstances();

            projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
            await vi.waitFor(() => expect(crumbsNativeLifecycleStore.value?.[DEVICE]).toBe('bound'));
            setParamMock.mockClear();

            setParamMock.mockImplementationOnce(async () => pending450.promise);
            projectWithCrumbs({ parameterValues: { filterCutoff: 450 } });
            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledExactlyOnceWith(DEVICE, 'filterCutoff', 450));

            projectWithCrumbs({ parameterValues: { filterCutoff: 300 } });
            pending450.resolve();

            await vi.waitFor(() => expect(setParamMock).toHaveBeenCalledTimes(2));
            expect(setParamMock).toHaveBeenNthCalledWith(2, DEVICE, 'filterCutoff', 300);
        } finally {
            pending450.resolve();
        }
    });
});
