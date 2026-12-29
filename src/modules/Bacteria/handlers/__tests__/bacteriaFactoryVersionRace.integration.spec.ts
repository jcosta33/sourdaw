import { change, clone } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { type BacteriaFactoryPatchAction } from '../../events/bacteriaAppActions';
import { fromBacteriaModAssignmentsState } from '../../models/BacteriaModAssignmentsState';
import { DEFAULT_PATCH } from '../../models/BacteriaPatch';
import { fromBacteriaSnapshotsState, toBacteriaSnapshotsState } from '../../models/BacteriaSnapshotsState';
import { bacteriaStore, setBacteriaModAssignments } from '../../stores/bacteriaStore';
import * as engine from '../../useCases/bacteriaParamBridge/pushBacteriaModAssignmentsToEngine';
import { captureBacteriaSnapshot } from '../../useCases/bacteriaParamBridge/captureBacteriaSnapshot';
import { setBacteriaModAssignmentsWithAudio } from '../../useCases/bacteriaParamBridge/setBacteriaModAssignmentsWithAudio';
import { hydrateBacteriaPatchFromProject } from '../../useCases/hydrateBacteriaPatchFromProject';
import { initBacteriaModAssignmentsPersistence } from '../../useCases/initBacteriaModAssignmentsPersistence';
import { bacteriaFactoryPatchPublication } from '../../useCases/bacteriaParamBridge/bacteriaFactoryPatchPublication';
import { handleSetBacteriaFactoryPatch } from '../handleSetBacteriaFactoryPatch';

type Root = { tracks: TrackStoreState };

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Missing project root');
    }
    return document;
}

describe('Bacteria factory publication version race', () => {
    beforeEach(async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('bacteria factory version race');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
    });

    afterEach(() => {
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('still applies an unguarded legacy device state action', () => {
        const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
        trackStore.set({
            tracks: [{ ...track, devices: [{
                id: 'bacteria-1', type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues: {},
            }] }],
            selectedTrackId: 'owner',
        });
        const state = { version: 2, data: { opaque: 'legacy' } };
        const result = getArrangementHandlers().setDeviceState.execute({
            type: 'setDeviceState', payload: { deviceId: 'bacteria-1', state },
        });
        expect(result).toEqual({ status: 'written' });
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(state);
    });

    it('refuses malformed direct guarded actions without changing the device', () => {
        const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
        const before = { version: 1, data: { sibling: 'original' } };
        trackStore.set({
            tracks: [{ ...track, devices: [{
                id: 'bacteria-1', type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues: {}, deviceState: before,
            }] }],
            selectedTrackId: 'owner',
        });
        const action = {
            type: 'setDeviceState' as const,
            payload: { deviceId: 'bacteria-1', state: { version: 1, data: { sibling: 'changed' } } },
        };
        for (const precondition of [null, false, {}, { trackId: '', version: 1, before: null },
            { trackId: 'owner', version: 1 }, { trackId: 'owner', version: 2, before: null },
            { trackId: 'owner', version: 1, before: { version: 1 } },
            { trackId: 'owner', version: 1, before, extra: true },
            { trackId: 'owner', version: 1, before: { ...before, extra: true } }]) {
            Reflect.set(action.payload, 'precondition', precondition);
            expect(getArrangementHandlers().setDeviceState.execute(action)?.status).toBe('conflict');
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
        }
        Reflect.set(action.payload, 'precondition', { trackId: 'owner', version: 1, before });
        Reflect.set(action.payload.state.data, 'invalid', Number.NaN);
        expect(getArrangementHandlers().setDeviceState.execute(action)?.status).toBe('conflict');
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(before);
        Reflect.deleteProperty(action.payload.state.data, 'invalid');
        const precondition = { trackId: 'owner', version: 1, before };
        Reflect.set(action.payload, 'precondition', precondition);
        for (const target of [action.payload, action.payload.state, precondition, before]) {
            for (const key of [Symbol('extra'), 'hidden']) {
                Object.defineProperty(target, key, { value: true, configurable: true });
                expect(getArrangementHandlers().setDeviceState.execute(action)?.status).toBe('conflict');
                Reflect.deleteProperty(target, key);
            }
        }
    });

    it.each(['unsupported', 'sibling', 'creation', 'chain', 'chain-exhaustion', 'unrelated', 'snapshot-unsupported', 'snapshot-sibling'] as const)(
        'resolves a late document change through Bacteria persistence (%s)',
        async (kind) => {
            fillActionDispatchRegisteredPorts();
            configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
            const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
            const before = toBacteriaSnapshotsState(DEFAULT_PATCH.snapshots, {
                modAssignments: [], sibling: 'original',
            });
            const unsupported = kind === 'unsupported' || kind === 'snapshot-unsupported';
            const snapshot = kind === 'snapshot-unsupported' || kind === 'snapshot-sibling';
            const chain = kind === 'chain' || kind === 'chain-exhaustion';
            let chainChanges = 0;
            let attempts = 0;
            trackStore.set({
                tracks: [{
                    ...track,
                    devices: [{
                        id: 'bacteria-1', type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues: {},
                        ...(kind === 'creation' ? {} : { deviceState: before }),
                    }],
                }],
                selectedTrackId: 'owner',
            });
            flushAutomergeStorageWrites();
            const handlers = getArrangementHandlers();
            let injected = false;
            clearHandlerRegistry();
            registerHandlerMap({
                ...handlers,
                setDeviceState: {
                    ...handlers.setDeviceState,
                    execute: (action, context) => {
                        attempts++;
                        if (kind === 'unrelated') {
                            return { status: 'conflict' };
                        }
                        const result = handlers.setDeviceState.execute(action, context);
                        if (!result || result.status !== 'written' || !result.commitValidation) {
                            return result;
                        }
                        const guard = result.commitValidation;
                        return {
                            ...result,
                            commitValidation: {
                                ...guard,
                                beforeCommit: () => {
                                    const failure = guard.beforeCommit();
                                    const repeatChainChange = kind === 'chain-exhaustion' && chainChanges < 5;
                                    if (!failure && (!injected || repeatChainChange)) {
                                        injected = true;
                                        const peer = change(clone(root()), (document) => {
                                            const devices = document.tracks.tracks[0]?.devices;
                                            const device = devices?.[0];
                                            if (!device) {
                                                throw new Error('Missing peer device');
                                            }
                                            if (chain && devices) {
                                                chainChanges++;
                                                devices.push({
                                                    id: `peer-device-${chainChanges}`, type: 'bacteria', name: 'Peer',
                                                    bypassed: false, parameterValues: {},
                                                });
                                                return;
                                            }
                                            device.deviceState = {
                                                version: unsupported ? 2 : 1,
                                                data: { ...before.data, sibling: 'peer' },
                                            };
                                        });
                                        replaceCrdtDocInLineage({ id: 'root', doc: peer });
                                        trackStore.hydrate({ keepLocalRuntimeState: true });
                                    }
                                    return failure;
                                },
                            },
                        };
                    },
                },
            });
            bacteriaStore.set({});
            setBacteriaModAssignments('bacteria-1', []);
            hydrateBacteriaPatchFromProject('bacteria-1');
            const push = vi.spyOn(engine, 'pushBacteriaModAssignmentsToEngine');
            const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
            const stop = initBacteriaModAssignmentsPersistence();
            const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
            const originalSnapshots = structuredClone(bacteriaStore.value?.['bacteria-1']?.patch.snapshots);
            try {
                if (snapshot) {
                    captureBacteriaSnapshot('bacteria-1', 0);
                } else {
                    setBacteriaModAssignmentsWithAudio('bacteria-1', rows);
                }
                if (kind === 'unrelated') {
                    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(expect.objectContaining({
                        message: 'Failed to persist Bacteria device state',
                    })));
                    expect(attempts).toBe(1);
                    expect(root().tracks.tracks[0]?.devices[0]?.deviceState).toEqual(before);
                    return;
                }
                await vi.waitFor(() => expect(injected).toBe(true));
                if (kind === 'chain-exhaustion') {
                    await vi.waitFor(() => expect(chainChanges).toBe(5));
                }
                await vi.waitFor(() => {
                    const saved = root().tracks.tracks[0]?.devices[0]?.deviceState;
                    expect(saved?.version).toBe(unsupported ? 2 : 1);
                    expect(saved?.data.sibling).toBe(chain ? 'original' : 'peer');
                    if (chain) {
                        expect(root().tracks.tracks[0]?.devices.map((device) => device.id)).toEqual([
                            'bacteria-1', ...Array.from({ length: chainChanges }, (_, index) => `peer-device-${index + 1}`),
                        ]);
                    }
                    if (snapshot) {
                        const session = bacteriaStore.value?.['bacteria-1']?.patch.snapshots;
                        expect(session).toEqual(fromBacteriaSnapshotsState(unsupported ? before : saved));
                        if (unsupported) {
                            expect(session).toEqual(originalSnapshots);
                            expect(saved?.data.snapshots).toEqual(before.data.snapshots);
                        } else {
                            expect(session).not.toEqual(originalSnapshots);
                        }
                    } else {
                        expect(fromBacteriaModAssignmentsState(saved)).toEqual(unsupported ? null : rows);
                        expect(bacteriaStore.value?.['bacteria-1']?.patch.modAssignments).toEqual(unsupported ? [] : rows);
                        expect(push).toHaveBeenLastCalledWith('bacteria-1', unsupported ? [] : rows);
                    }
                });
            } finally {
                stop();
                push.mockRestore();
                errors.mockRestore();
                bacteriaStore.set({});
                clearHandlerRegistry();
            }
        }
    );

    it.each([0, 2, 'creation', 'replacement', 'sibling'] as const)(
        'rejects a guarded mirror when the document changes at publication (%s)',
        (changeKind) => {
            const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
            const before = { version: 1, data: { modAssignments: [], sibling: 'original' } };
            const initial = changeKind === 'creation' ? undefined : before;
            trackStore.set({
                tracks: [{ ...track, devices: [{
                    id: 'bacteria-1', type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues: {},
                    ...(initial ? { deviceState: initial } : {}),
                }] }],
                selectedTrackId: 'owner',
            });
            flushAutomergeStorageWrites();
            const action = {
                type: 'setDeviceState' as const,
                payload: {
                    deviceId: 'bacteria-1',
                    state: { version: 1, data: { modAssignments: ['local'], sibling: 'original' } },
                    precondition: { trackId: 'owner', version: 1, before: initial ?? null },
                },
            };
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                const result = getArrangementHandlers().setDeviceState.execute(action);
                if (!result || result.status !== 'written' || !result.commitValidation) {
                    throw new Error('Expected a guarded device state write');
                }
                return result.commitValidation;
            });
            if (transaction.status !== 'returned' || !transaction.value) {
                throw new Error('Expected a prepared transaction');
            }
            const guard = transaction.value;
            transaction.validateCommit(() => {
                const failure = guard.beforeCommit();
                expect(failure).toBeNull();
                const peer = change(clone(root()), (document) => {
                    const devices = document.tracks.tracks[0]?.devices;
                    const device = devices?.[0];
                    if (!device || !devices) {
                        throw new Error('Missing peer device');
                    }
                    if (changeKind === 'replacement') {
                        devices[0] = { ...device };
                    } else {
                        device.deviceState = {
                            version: typeof changeKind === 'number' ? changeKind : 1,
                            data: { modAssignments: [], sibling: 'peer' },
                        };
                    }
                });
                replaceCrdtDocInLineage({ id: 'root', doc: peer });
                trackStore.hydrate({ keepLocalRuntimeState: true });
                return failure;
            });
            const beforeMutation = vi.fn(guard.beforeMutation);
            transaction.validateDocument('root', guard.validateDocument, beforeMutation);
            try {
                expect(() => transaction.commit()).toThrow();
                expect(beforeMutation).toHaveBeenCalled();
                const saved = root().tracks.tracks[0]?.devices[0]?.deviceState;
                expect(saved).toEqual(changeKind === 'replacement' ? before : {
                    version: typeof changeKind === 'number' ? changeKind : 1,
                    data: { modAssignments: [], sibling: 'peer' },
                });
            } finally {
                transaction.abort();
                guard.release();
            }
        }
    );

    it.each([
        [0, false],
        [2, false],
        ['missing', false],
        [1, false],
        [2, true],
    ] as const)('handles peer envelope version %s with late mutation %s', (version, lateMutation) => {
        const track = createTrack({ id: 'owner', kind: 'audio', name: 'Owner', withoutDefaultDevice: true });
        const before = { version: 1, data: { modAssignments: [], futureKey: 'original' } };
        const rows = [{ sourceId: 'lfo1', targetParam: 'band0_drive', amount: 0.5, bipolar: true }];
        trackStore.set({
            tracks: [{
                ...track,
                devices: [{
                    id: 'bacteria-1',
                    type: 'bacteria',
                    name: 'Bacteria',
                    bypassed: false,
                    parameterValues: {},
                    deviceState: before,
                }],
            }],
            selectedTrackId: 'owner',
        });
        flushAutomergeStorageWrites();
        const action: BacteriaFactoryPatchAction = {
            type: 'setBacteriaFactoryPatch',
            payload: {
                trackId: 'owner',
                deviceId: 'bacteria-1',
                deviceIds: ['bacteria-1'],
                label: 'Load Bacteria',
                before: { name: 'Bacteria', deviceState: before, parameterValues: {} },
                after: { name: 'Preset', deviceState: { version: 1, data: { ...before.data, modAssignments: rows } }, parameterValues: {} },
            },
        };
        const context = { actions: [action], actionIndex: 0 };
        expect(handleSetBacteriaFactoryPatch.validate?.(action, context)).toBe(true);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            const result = handleSetBacteriaFactoryPatch.execute(action, context);
            if (!result || result.status !== 'written' || !result.commitValidation) {
                throw new Error('Expected a guarded factory write');
            }
            return result;
        });
        if (transaction.status !== 'returned' || !transaction.value?.commitValidation) {
            throw new Error('Expected a prepared factory transaction');
        }
        const result = transaction.value;
        const guard = result.commitValidation;
        const installPeer = (): void => {
            const peer = change(clone(root()), (document) => {
                const device = document.tracks.tracks[0]?.devices[0];
                if (!device) {
                    throw new Error('Missing peer device');
                }
                device.deviceState = {
                    version: version === 'missing' ? 1 : version,
                    data: { modAssignments: [], futureKey: 'peer' },
                };
                if (version === 'missing') {
                    Reflect.deleteProperty(device.deviceState, 'version');
                }
            });
            replaceCrdtDocInLineage({ id: 'root', doc: peer });
            trackStore.hydrate({ keepLocalRuntimeState: true });
        };
        transaction.validateCommit(() => {
            const failure = guard.beforeCommit();
            if (lateMutation) {
                expect(failure).toBeNull();
                installPeer();
            }
            return failure;
        });
        const beforeMutation = vi.fn((document: Parameters<NonNullable<typeof guard.beforeMutation>>[0]) =>
            guard.beforeMutation?.(document) ?? null
        );
        transaction.validateDocument('root', (document) => {
            const failure = guard.validateDocument(document);
            if (failure) {
                throw new Error(failure);
            }
            return null;
        }, beforeMutation);
        try {
            if (!lateMutation) {
                installPeer();
            }
            if (version === 1) {
                transaction.commit();
            } else {
                expect(() => transaction.commit()).toThrow();
                transaction.abort();
            }
            if (lateMutation) {
                expect(beforeMutation).toHaveBeenCalled();
                expect(beforeMutation.mock.results[0]?.value).toBeTruthy();
            }
            const saved = root().tracks.tracks[0]?.devices[0]?.deviceState;
            const data = { modAssignments: version === 1 ? rows : [], futureKey: 'peer' };
            expect(saved).toEqual(version === 'missing' ? { data } : { version, data });
        } finally {
            transaction.abort();
            guard.release();
            bacteriaFactoryPatchPublication.release(action.payload);
        }
    });
});
