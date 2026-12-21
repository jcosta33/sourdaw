import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

await vi.hoisted(async () => {
    const { createMockAudioContext, createMockAudioNode } = await import('#/helpers/__tests__/audioContext.mock');
    // The engine rebuilds a track's strip when its freeze state changes, which needs a context to build it on.
    vi.stubGlobal('AudioContext', createMockAudioContext);
    vi.stubGlobal('AudioWorkletNode', function MockAudioWorkletNode(this: object) {
        Object.assign(this, createMockAudioNode('audio-worklet'));
    });
});

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    compileVersionedCommandBatchEnvelope,
    executeAppActionBatch,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    redo,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { configureAudioDeviceRuntimeSink, initEngineDeviceCollaborators } from '#/modules/AudioEngine/useCases';

import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

function readTrack(trackId: string) {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

const frozenDevice = {
    id: 'frozen-eq',
    name: 'EQ',
    type: 'builtin-eq',
    bypassed: false,
    parameterValues: {},
};

type ProjectRoot = { tracks: NonNullable<typeof trackStore.value> };

function rawTrack(trackId: string) {
    settlePendingProjectWritesAndCaptureRevision();
    const document = getCrdtDoc<ProjectRoot>('root');
    if (!document) {
        throw new Error('Expected the project document');
    }
    const track = Automerge.toJS(document).tracks.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        throw new Error(`Expected the raw document track ${trackId}`);
    }
    return track;
}

/** The action batch route runs the handler's own validation before anything is written. */
function runUnfreezeThroughBatch(trackIds: readonly string[]) {
    return executeAppActionBatch(trackIds.map((trackId) => ({ type: 'unfreezeTrack', payload: { trackId } })));
}

/** Unfreeze has no executable descriptor (#7980), so an agent's versioned command batch naming it cannot compile. */
function compileThroughEnvelope(trackId: string) {
    const baseRevision = captureProjectRevision();
    return compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: 'batch-envelope',
        commands: [
            serializeVersionedCommandEnvelope(
                migrateLegacyAppActionToVersionedCommandEnvelope({
                    action: { type: 'unfreezeTrack', payload: { trackId } },
                    normalizedProjectRevision: baseRevision,
                })
            ),
        ],
        intent: 'Unfreeze a track',
        mode: 'commit',
        projectId: 'project-envelope',
        runId: 'run-envelope',
    });
}

describe('unfreezeTrack through the action batch route', () => {
    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        initEngineDeviceCollaborators();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('unfreeze track batch route');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        trackStore.set({
            tracks: [
                TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
                TrackDummy.create({
                    id: 'frozen-track',
                    frozen: true,
                    frozenBufferId: 'freeze-1',
                    freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
                    devices: [structuredClone(frozenDevice)],
                }),
                TrackDummy.create({ id: 'live-track' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('is refused by the versioned envelope route, writing nothing', () => {
        const before = JSON.stringify(trackStore.value);

        expect(() => compileThroughEnvelope('frozen-track')).toThrow(NOT_DETERMINISTIC);
        expect(JSON.stringify(trackStore.value)).toBe(before);
    });

    it('unfreezes a frozen track', async () => {
        const result = await runUnfreezeThroughBatch(['frozen-track']);

        expect(result).toMatchObject({ status: 'committed' });
        expect(readTrack('frozen-track')).toMatchObject({ frozen: false, freezeState: { status: 'unfrozen' } });
    });

    it.each([
        ['a track that is not frozen', 'live-track', 'is not frozen'],
        ['the master track, which cannot be frozen', 'master', 'is not frozen'],
    ])('refuses %s and writes nothing', async (_name, trackId, reason) => {
        const before = JSON.stringify(trackStore.value);

        const result = await runUnfreezeThroughBatch([trackId]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain(reason);
        expect(JSON.stringify(trackStore.value)).toBe(before);
    });

    it('rejects a track that does not exist at preflight and writes nothing', async () => {
        const before = JSON.stringify(trackStore.value);

        const result = await runUnfreezeThroughBatch(['ghost-track']);

        expect(result).toMatchObject({
            status: 'rejected',
            reason: 'Could not preflight unfreezeTrack: Track "ghost-track" does not exist',
        });
        expect(JSON.stringify(trackStore.value)).toBe(before);
    });

    it('refuses a second unfreeze of one track in a batch, planning against what the first leaves', async () => {
        const result = await runUnfreezeThroughBatch(['frozen-track', 'frozen-track']);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('is not frozen');
        expect(readTrack('frozen-track')).toMatchObject({ frozen: true, freezeState: { status: 'frozen' } });
    });

    it('undoes a grouped removeDevice + unfreezeTrack, restoring the frozen owner before the device guard reads it', async () => {
        const result = await executeAppActionBatch(
            [
                { type: 'removeDevice', payload: { deviceId: frozenDevice.id } },
                { type: 'unfreezeTrack', payload: { trackId: 'frozen-track' } },
            ],
            { groupId: 'remove-device-unfreeze', groupLabel: 'Remove EQ and unfreeze' }
        );

        expect(result).toMatchObject({ status: 'committed' });
        expect(readTrack('frozen-track')).toMatchObject({ frozen: false, devices: [] });
        expect(rawTrack('frozen-track')).toMatchObject({ frozen: false, devices: [] });
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['removeDevice', 'unfreezeTrack']);
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.inverseAction : null))
        ).toMatchObject([
            {
                type: 'restoreDevice',
                payload: { trackId: 'frozen-track', expectedFrozen: true },
            },
            {
                type: 'restoreFreezeState',
                payload: {
                    trackId: 'frozen-track',
                    expected: { frozen: false, freezeState: { status: 'unfrozen' } },
                    replacement: {
                        frozen: true,
                        frozenBufferId: 'freeze-1',
                        freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
                    },
                },
            },
        ]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(readTrack('frozen-track')).toMatchObject({
            frozen: true,
            frozenBufferId: 'freeze-1',
            freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
            devices: [frozenDevice],
        });
        expect(rawTrack('frozen-track')).toMatchObject({
            frozen: true,
            frozenBufferId: 'freeze-1',
            freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
            devices: [frozenDevice],
        });
    });

    it('redoes a grouped unfreezeTrack + addDevice, restoring the unfrozen owner before the add guard reads it', async () => {
        const result = await executeAppActionBatch(
            [
                { type: 'unfreezeTrack', payload: { trackId: 'frozen-track' } },
                { type: 'addDevice', payload: { trackId: 'frozen-track', deviceType: 'builtin-eq' } },
            ],
            { groupId: 'unfreeze-add-device', groupLabel: 'Unfreeze and add EQ' }
        );

        expect(result).toMatchObject({ status: 'committed' });
        const added = readTrack('frozen-track')?.devices.find((device) => device.id !== frozenDevice.id);
        if (!added) {
            throw new Error('Expected the added device');
        }
        expect(readTrack('frozen-track')).toMatchObject({ frozen: false, devices: [frozenDevice, added] });
        expect(rawTrack('frozen-track')).toMatchObject({ frozen: false, devices: [frozenDevice, added] });
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['unfreezeTrack', 'addDevice']);
        expect(
            undoHistoryStore.value?.past.map((entry) => (entry.kind === 'action' ? entry.inverseAction : null))
        ).toMatchObject([
            {
                type: 'restoreFreezeState',
                payload: {
                    trackId: 'frozen-track',
                    replacement: { frozen: true, frozenBufferId: 'freeze-1' },
                },
            },
            {
                type: 'removeDevice',
                payload: { deviceId: added.id, expectedFrozen: false },
            },
        ]);

        await expect(undo()).resolves.toEqual({ headConsumed: true });
        expect(readTrack('frozen-track')).toMatchObject({
            frozen: true,
            frozenBufferId: 'freeze-1',
            freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
            devices: [frozenDevice],
        });
        expect(rawTrack('frozen-track')).toMatchObject({
            frozen: true,
            frozenBufferId: 'freeze-1',
            freezeState: { status: 'frozen', freezeId: 'freeze-1', frozenBufferId: 'freeze-1' },
            devices: [frozenDevice],
        });

        await redo();
        expect(readTrack('frozen-track')).toMatchObject({
            frozen: false,
            freezeState: { status: 'unfrozen' },
            devices: [frozenDevice, added],
        });
        expect(rawTrack('frozen-track')).toMatchObject({
            frozen: false,
            freezeState: { status: 'unfrozen' },
            devices: [frozenDevice, added],
        });
    });
});
