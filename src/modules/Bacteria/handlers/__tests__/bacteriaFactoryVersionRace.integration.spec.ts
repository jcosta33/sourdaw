import { change, clone } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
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
