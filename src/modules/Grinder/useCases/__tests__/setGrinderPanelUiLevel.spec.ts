import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

import { grinderDisclosureLevelFromState } from '../../models/GrinderDisclosure';
import { DEFAULT_PATCH } from '../../models/GrinderPatch';
import { grinderStore } from '../../stores/grinderStore';
import { setGrinderPanelUiLevel } from '../setGrinderPanelUiLevel';

import type { TrackStoreState } from '#/modules/Arrangement/stores';

registerDeviceEnginePorts();

function tracksWithTwoGrinderDevices() {
    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Grinder A',
                        type: 'grinder',
                        bypassed: false,
                        parameterValues: { gain: 8, master: 4 },
                        deviceState: { version: 1, data: { unrelated: 'preserve' } },
                    },
                    { id: 'b', name: 'Grinder B', type: 'grinder', bypassed: false, parameterValues: {} },
                ],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

function projectState(deviceId: string) {
    return trackStore.value?.tracks.flatMap((track) => track.devices).find((device) => device.id === deviceId)
        ?.deviceState;
}

function rawProjectState(deviceId: string) {
    return getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')
        ?.tracks.tracks.flatMap((track) => track.devices)
        .find((device) => device.id === deviceId)?.deviceState;
}

function rawProjectTracks() {
    return getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root')?.tracks.tracks;
}

function withDuplicateDevice(state: TrackStoreState, type: string, separateTrack: boolean): TrackStoreState {
    const track = state.tracks[0];
    const device = track?.devices[0];
    if (!track || !device) {
        throw new Error('Missing fixture device');
    }
    const duplicate = {
        ...device,
        type,
        name: 'Other device with the same id',
        parameterValues: { untouched: 17 },
        deviceState: { version: 99, data: { future: 'preserve duplicate state' } },
    };
    if (separateTrack) {
        return { ...state, tracks: [...state.tracks, { ...track, id: 'track-2', devices: [duplicate] }] };
    }
    return { ...state, tracks: [{ ...track, devices: [...track.devices, duplicate] }] };
}

async function requestDuringSnapshotEdit(edit: (state: TrackStoreState) => TrackStoreState): Promise<void> {
    let allowEdit!: () => void;
    let releaseTransaction!: () => void;
    let markStarted!: () => void;
    let markEdited!: () => void;
    const editAllowed = new Promise<void>((resolve) => {
        allowEdit = resolve;
    });
    const transactionRelease = new Promise<void>((resolve) => {
        releaseTransaction = resolve;
    });
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const edited = new Promise<void>((resolve) => {
        markEdited = resolve;
    });
    const transaction = transactSnapshot(async (snapshotTransaction) => {
        markStarted();
        await editAllowed;
        const storageTransaction = runWithAutomergeStorageTransaction(snapshotTransaction, () => {
            trackStore.set(edit(trackStore.value!));
        });
        storageTransaction.commit();
        markEdited();
        await transactionRelease;
    });
    await started;
    const request = setGrinderPanelUiLevel('a', 5);
    allowEdit();
    await edited;
    releaseTransaction();
    await transaction;
    await request;
}

async function requestDuringSnapshotAdmission(edit: () => void): Promise<void> {
    let markStarted!: () => void;
    let releaseTransaction!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
        releaseTransaction = resolve;
    });
    const transaction = transactSnapshot(async () => {
        markStarted();
        await release;
    });
    await started;
    const request = setGrinderPanelUiLevel('a', 5);
    try {
        edit();
    } finally {
        releaseTransaction();
        await transaction;
        await request;
    }
}

describe('setGrinderPanelUiLevel project path', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Grinder disclosure integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        agentProjectRepairStateStore.set(null);
        vi.mocked(notifyUser).mockClear();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        grinderStore.set({});
        trackStore.set({ ...defaultTrackState, tracks: tracksWithTwoGrinderDevices() });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        removeCrdtDoc('disclosure-authority-change');
        configureAutomergeStoragePort(null);
    });

    it('restores distinct addressed tiers from saved Automerge binary bytes after session loss', async () => {
        await setGrinderPanelUiLevel('a', 5);
        await setGrinderPanelUiLevel('b', 2);

        expect(projectState('a')).toEqual({ version: 1, data: { unrelated: 'preserve', disclosureTier: 'lab' } });
        expect(projectState('b')).toEqual({ version: 1, data: { disclosureTier: 'shape' } });
        const source = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root');
        if (!source) {
            throw new Error('Missing project document');
        }
        const bytes = Automerge.save(source);
        const loaded = Automerge.load<{ tracks: Pick<TrackStoreState, 'tracks'> }>(bytes);
        const projected = sanitizeTrackSnapshot(Automerge.toJS(loaded).tracks);
        resetCrdtProjectAuthority('Binary-restored Grinder project');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        trackStore.set({ ...defaultTrackState, tracks: projected.tracks });
        flushAutomergeStorageWrites();
        grinderStore.set({});
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(5);
        expect(grinderDisclosureLevelFromState(projectState('b'))).toBe(2);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({ gain: 8, master: 4 });
    });

    it('changes disclosure without replacing the live patch or its baseline snapshot', async () => {
        const instance = { patch: structuredClone(DEFAULT_PATCH), basePatch: structuredClone(DEFAULT_PATCH) };
        grinderStore.set({ a: instance });
        await setGrinderPanelUiLevel('a', 4);
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(4);
        expect(grinderStore.value?.a).toBe(instance);
    });

    it('persists the latest rapid choice for one device after snapshot work releases', async () => {
        let markStarted!: () => void;
        let releaseTransaction!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        const release = new Promise<void>((resolve) => {
            releaseTransaction = resolve;
        });
        const before = trackStore.value?.tracks[0]?.devices[0];
        const transaction = transactSnapshot(async () => {
            markStarted();
            await release;
        });
        await started;

        const shape = setGrinderPanelUiLevel('a', 2);
        const route = setGrinderPanelUiLevel('a', 4);
        releaseTransaction();
        await transaction;
        await Promise.all([shape, route]);

        expect(rawProjectState('a')).toEqual({
            version: 1,
            data: { unrelated: 'preserve', disclosureTier: 'route' },
        });
        expect(projectState('a')).toEqual(rawProjectState('a'));
        expect(projectState('b')).toBeUndefined();
        const after = trackStore.value?.tracks[0]?.devices[0];
        expect(after?.parameterValues).toEqual(before?.parameterValues);
        expect(after?.bypassed).toBe(before?.bypassed);
        grinderStore.set({});
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(4);
    });

    it('refuses an unknown state version without replacing or disclosing a choice', async () => {
        const tracks = tracksWithTwoGrinderDevices();
        const device = tracks[0]?.devices[0];
        if (!device) {
            throw new Error('Missing fixture device');
        }
        device.deviceState = { version: 99, data: { disclosureTier: 'lab', future: 'value' } };
        trackStore.set({ ...defaultTrackState, tracks });

        await setGrinderPanelUiLevel('a', 4);
        expect(projectState('a')).toEqual({ version: 99, data: { disclosureTier: 'lab', future: 'value' } });
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('newer version'), 'warning');
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(1);
    });

    it('does not create state for a missing device', async () => {
        await setGrinderPanelUiLevel('missing', 5);
        expect(projectState('a')).toEqual({ version: 1, data: { unrelated: 'preserve' } });
    });

    it('does not write a unique device of another type', async () => {
        const tracks = tracksWithTwoGrinderDevices();
        const device = tracks[0]?.devices[0];
        if (!device) {
            throw new Error('Missing fixture device');
        }
        device.type = 'compressor';
        trackStore.set({ ...defaultTrackState, tracks });
        flushAutomergeStorageWrites();
        const before = structuredClone(tracks);

        await setGrinderPanelUiLevel('a', 5);

        expect(trackStore.value?.tracks).toEqual(before);
        expect(rawProjectTracks()).toEqual(before);
    });

    it.each([
        { type: 'grinder', separateTrack: false },
        { type: 'grinder', separateTrack: true },
        { type: 'compressor', separateTrack: false },
        { type: 'compressor', separateTrack: true },
    ])('refuses an existing $type id duplicate with separateTrack=$separateTrack', async ({ type, separateTrack }) => {
        const state = withDuplicateDevice(trackStore.value!, type, separateTrack);
        trackStore.set(state);
        flushAutomergeStorageWrites();
        const before = structuredClone(state.tracks);

        await setGrinderPanelUiLevel('a', 5);

        expect(trackStore.value?.tracks).toEqual(before);
        expect(rawProjectTracks()).toEqual(before);
    });

    it.each([
        { type: 'grinder', separateTrack: false },
        { type: 'grinder', separateTrack: true },
        { type: 'compressor', separateTrack: false },
        { type: 'compressor', separateTrack: true },
    ])(
        'refuses a $type id duplicate introduced during snapshot admission with separateTrack=$separateTrack',
        async ({ type, separateTrack }) => {
            const capturedDevice = trackStore.value?.tracks[0]?.devices[0];
            let expectedTracks: TrackStoreState['tracks'] = [];
            await requestDuringSnapshotAdmission(() => {
                const next = withDuplicateDevice(trackStore.value!, type, separateTrack);
                trackStore.set(next);
                expect(trackStore.value?.tracks[0]?.devices[0]).toBe(capturedDevice);
                expectedTracks = structuredClone(next.tracks);
            });

            expect(trackStore.value?.tracks[0]?.devices[0]).toBe(capturedDevice);
            flushAutomergeStorageWrites();
            expect(trackStore.value?.tracks).toEqual(expectedTracks);
            expect(rawProjectTracks()).toEqual(expectedTracks);
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
        }
    );

    it('leaves project and visible tier unchanged when the command admission refuses', async () => {
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'repair-revision',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        await setGrinderPanelUiLevel('a', 5);

        expect(projectState('a')).toEqual({ version: 1, data: { unrelated: 'preserve' } });
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(1);
        expect(notifyUser).toHaveBeenCalledWith(
            'Project repair is required before project actions can execute',
            'warning'
        );
    });

    it('keeps a newer device state committed while disclosure waits for a snapshot', async () => {
        const newerState = { version: 99, data: { disclosureTier: 'shape', future: 'value' } };
        await requestDuringSnapshotEdit((state) => ({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) =>
                    device.id === 'a' ? { ...device, deviceState: newerState } : device
                ),
            })),
        }));

        expect(rawProjectState('a')).toEqual(newerState);
        expect(projectState('a')).toEqual(newerState);
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
    });

    it('keeps a same-version metadata edit committed while disclosure waits', async () => {
        const newerState = { version: 1, data: { unrelated: 'newer', future: 'value' } };
        await requestDuringSnapshotEdit((state) => ({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) =>
                    device.id === 'a' ? { ...device, deviceState: newerState } : device
                ),
            })),
        }));

        expect(rawProjectState('a')).toEqual(newerState);
        expect(projectState('a')).toEqual(newerState);
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
    });

    it('does not address a replacement device that reuses the captured id', async () => {
        const replacement = { version: 1, data: { unrelated: 'preserve' } };
        await requestDuringSnapshotEdit((state) => ({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                devices: track.devices.map((device) =>
                    device.id === 'a' ? { ...device, name: 'Replacement Grinder', deviceState: replacement } : device
                ),
            })),
        }));

        expect(rawProjectState('a')).toEqual(replacement);
        expect(projectState('a')).toEqual(replacement);
        expect(trackStore.value?.tracks[0]?.devices[0]?.name).toBe('Replacement Grinder');
        expect(grinderDisclosureLevelFromState(projectState('a'))).toBe(1);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
    });

    it('does not carry a pending choice into a successor project with the same device id', async () => {
        let markStarted!: () => void;
        let releaseTransaction!: () => void;
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });
        const release = new Promise<void>((resolve) => {
            releaseTransaction = resolve;
        });
        const transaction = transactSnapshot(async () => {
            markStarted();
            await release;
        });
        await started;

        const request = setGrinderPanelUiLevel('a', 4);
        resetCrdtProjectAuthority('Successor Grinder project');
        trackStore.set({ ...defaultTrackState, tracks: tracksWithTwoGrinderDevices() });
        flushAutomergeStorageWrites();
        releaseTransaction();
        await transaction;
        await request;

        expect(rawProjectState('a')).toEqual({ version: 1, data: { unrelated: 'preserve' } });
        expect(projectState('a')).toEqual(rawProjectState('a'));
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
    });

    it('refuses a pending choice after only project authority changes, retaining the captured device object', async () => {
        const capturedDevice = trackStore.value?.tracks[0]?.devices[0];
        const before = structuredClone(trackStore.value?.tracks);
        const identity = captureProjectIdentity();
        await requestDuringSnapshotAdmission(() => {
            createCrdtDoc('disclosure-authority-change');
            expect(captureProjectIdentity()).not.toBe(identity);
            expect(trackStore.value?.tracks[0]?.devices[0]).toBe(capturedDevice);
        });

        expect(trackStore.value?.tracks[0]?.devices[0]).toBe(capturedDevice);
        expect(trackStore.value?.tracks).toEqual(before);
        expect(rawProjectTracks()).toEqual(before);
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('changed'), 'warning');
    });
});
