import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { captureLiveClapAuxReturnRemoval } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { applyImportedProjectData, runProjectLoadTransaction } from '#/modules/Project/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import {
    clapAuxReturnStore,
    isClapAuxReturn,
    isPersistedClapAuxReturn,
    readClapAuxReturnRowIds,
    readPersistedClapAuxReturn,
} from '../../stores/clapAuxReturnStore';
import { readClapAuxReturnWitness } from '../../stores/clapAuxReturnWitnessStore';
import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { prepareLiveClapAuxReturnRemoval } from '../clapAuxReturn/prepareLiveClapAuxReturnRemoval';
import { rememberClapAuxReturnWitness } from '../clapAuxReturn/rememberClapAuxReturnWitness';
import { resetClapAuxReturnWitnesses } from '../clapAuxReturn/resetClapAuxReturnWitnesses';
import { restoreClapAuxReturnFromProject } from '../clapAuxReturn/restoreClapAuxReturnFromProject';

fillCommittedLoopSlotsPort();

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    captureLiveClapAuxReturnRemoval: vi.fn(),
}));

const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const vst3Route: ClapAuxReturn = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    busId: 'return',
    pluginId: 'vst3-harness',
    direction: 'output',
    portName: 'Mono Return',
};

const secondVst3Route: ClapAuxReturn = {
    ...vst3Route,
    busId: 'return-b',
    portName: 'Return B',
};

const clapRoute: ClapAuxReturn = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    busId: 'return-b',
    pluginId: 'vst3-harness',
    direction: 'output',
    portId: 12,
};

function currentRouteDocument() {
    const doc = getCrdtDoc('root');
    if (!doc) {
        throw new Error('Expected a committed route document');
    }
    return doc;
}

function prepareRollingVst3Removal() {
    const witness = { instanceId: 'loaded-vst3', layoutWitness: '57', name: 'Mono Return' };
    rememberClapAuxReturnWitness(vst3Route, witness);
    transportStore.set({ ...defaultTransportState, isPlaying: true });
    return prepareLiveClapAuxReturnRemoval(vst3Route, {
        route: vst3Route,
        witness,
        active: true,
        reason: null,
        admission: {
            engineIncarnation: '12345678-1234-4234-8234-123456789abc:1',
            batchesApplied: 6,
            connectedBatch: 5,
        },
    });
}

type Removal = NonNullable<ReturnType<typeof captureLiveClapAuxReturnRemoval>>;

function stubRollingRemoval() {
    const receipt = { isCurrent: () => true, saved: vi.fn(), unsaved: vi.fn() };
    const remove = vi.fn<Removal>().mockResolvedValue({ outcome: 'disconnected', receipt });
    vi.mocked(captureLiveClapAuxReturnRemoval).mockReturnValue(remove);
    return { remove, receipt };
}

describe('VST3 auxiliary return history and persistence', () => {
    beforeEach(() => {
        automergeStorage.configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('VST3 auxiliary return history');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        fillCommandRegisteredPorts();
        injectDependencies(notifyUser, { eventBus: { emit: vi.fn(() => Promise.resolve()) } });
        clearHandlerRegistry();
        clearUndoHistory();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        resetActionReplayAuthority();
        transportStore.set(defaultTransportState);
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
                    devices: [
                        {
                            id: 'instrument',
                            name: 'VST3 Harness',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'vst3-harness',
                            externalInstanceId: 'loaded-vst3',
                        },
                    ],
                },
                createTrack({ id: 'return', name: 'Return', kind: 'bus' }),
                createTrack({ id: 'return-b', name: 'Return B', kind: 'bus' }),
                createTrack({ id: 'third', name: 'Third Bus', kind: 'bus' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        resetClapAuxReturnWitnesses();
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
        recordingStartStore.set(false);
        automergeStorage.configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('sets, undoes, and redoes a VST3 auxiliary return by stable portName with VST3 history labels', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: vst3Route, expectedRoute: null } });

        expect(getClapAuxReturn('return')).toEqual(vst3Route);
        expect(currentRouteDocument().clapAuxReturn).toEqual({ routesByBusId: { return: vst3Route } });
        expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { return: vst3Route } });
        expect(undoHistoryStore.value?.past.at(-1)?.label).toBe('Set VST3 auxiliary return');

        await undo();
        expect(getClapAuxReturn('return')).toBeNull();
        expect(currentRouteDocument().clapAuxReturn).toEqual({ routesByBusId: {} });

        await redo();
        expect(getClapAuxReturn('return')).toEqual(vst3Route);
        expect(currentRouteDocument().clapAuxReturn).toEqual({ routesByBusId: { return: vst3Route } });

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: vst3Route } });
        expect(undoHistoryStore.value?.past.at(-1)?.label).toBe('Disconnect VST3 auxiliary return');
        expect(getClapAuxReturn('return')).toBeNull();

        await undo();
        expect(getClapAuxReturn('return')).toEqual(vst3Route);
    });

    it('pairs two distinct VST3 returns and refuses duplicate portName, 3rd bus, and CLAP+VST3 pairing', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: vst3Route, expectedRoute: null } });

        await expect(
            executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: { ...secondVst3Route, portName: vst3Route.portName }, expectedRoute: null },
            })
        ).rejects.toThrow('This VST3 output is already assigned to another Bus.');

        await expect(
            executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: clapRoute, expectedRoute: null },
            })
        ).rejects.toThrow('Select two auxiliary returns on the same');

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: secondVst3Route, expectedRoute: null } });
        expect(readPersistedClapAuxReturn()).toEqual([vst3Route, secondVst3Route]);

        await expect(
            executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: { ...vst3Route, busId: 'third', portName: 'Return C' }, expectedRoute: null },
            })
        ).rejects.toThrow('Only two auxiliary returns can be selected.');
    });

    it('rejects malformed routes mixing portId and portName or carrying an empty portName', () => {
        expect(isClapAuxReturn(vst3Route)).toBe(true);
        expect(isClapAuxReturn({ ...vst3Route, portName: '' })).toBe(false);
        expect(isClapAuxReturn({ ...vst3Route, portId: 12 })).toBe(false);
        expect(isPersistedClapAuxReturn([vst3Route, clapRoute])).toBe(false);
        expect(isPersistedClapAuxReturn([vst3Route, secondVst3Route])).toBe(true);
    });

    it(
        'persists paired VST3 returns, validates project import, and restores exact portName without a live plugin',
        async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: vst3Route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: secondVst3Route, expectedRoute: null } });

        const persisted = readPersistedClapAuxReturn();
        expect(persisted).toEqual([vst3Route, secondVst3Route]);
        expect(isPersistedClapAuxReturn(persisted)).toBe(true);

        const baseImportData = {
            version: 3,
            meta: {
                name: 'VST3 Return Song',
                createdAt: 0,
                updatedAt: 0,
                keyRoot: 0,
                scaleName: 'Major',
                tuning: { name: 'Equal temperament', frequencies: [] },
            },
            arrangement: { tracks: [] },
        };

        const validTransaction = runProjectLoadTransaction();
        const validPrepare = vi.spyOn(validTransaction, 'prepare').mockResolvedValue(false);
        await expect(
            applyImportedProjectData({
                data: { ...baseImportData, clapAuxReturn: persisted },
                transaction: validTransaction,
            })
        ).resolves.toBe(false);
        expect(validPrepare).toHaveBeenCalledExactlyOnceWith();

        const mixedTransaction = runProjectLoadTransaction();
        const mixedPrepare = vi.spyOn(mixedTransaction, 'prepare').mockResolvedValue(false);
        await expect(
            applyImportedProjectData({
                data: { ...baseImportData, clapAuxReturn: [vst3Route, clapRoute] },
                transaction: mixedTransaction,
            })
        ).resolves.toBe(false);
        expect(mixedPrepare).not.toHaveBeenCalled();

        // Reopen with missing plugin instance: exact portName identity survives without silent retargeting.
        resetClapAuxReturnWitnesses();
        trackStore.set({
            tracks: [
                createTrack({ id: 'keys', name: 'Keys', kind: 'midi', withoutDefaultDevice: true }),
                createTrack({ id: 'return', name: 'Return', kind: 'bus' }),
                createTrack({ id: 'return-b', name: 'Return B', kind: 'bus' }),
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        restoreClapAuxReturnFromProject(persisted ?? null);

        expect(getClapAuxReturn('return')).toEqual(vst3Route);
        expect(getClapAuxReturn('return-b')).toEqual(secondVst3Route);
        expect(readClapAuxReturnWitness(vst3Route)).toBeUndefined();
        expect(readClapAuxReturnWitness(secondVst3Route)).toBeUndefined();
    });

    it(
        'prepares and commits rolling live removal on a VST3 return while keeping sibling ownership intact',
        async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: vst3Route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: secondVst3Route, expectedRoute: null } });
        const siblingOwners = readClapAuxReturnRowIds(currentRouteDocument(), secondVst3Route);
        const { remove, receipt } = stubRollingRemoval();

        const prepared = prepareRollingVst3Removal();
        if ('reason' in prepared) {
            throw new Error(prepared.reason);
        }

        await executeAppAction(prepared.action);
        expect(remove).toHaveBeenCalledOnce();
        expect(receipt.saved).toHaveBeenCalledOnce();
        expect(readPersistedClapAuxReturn()).toEqual(secondVst3Route);
        expect(readClapAuxReturnRowIds(currentRouteDocument(), secondVst3Route)).toEqual(siblingOwners);
    });
});
