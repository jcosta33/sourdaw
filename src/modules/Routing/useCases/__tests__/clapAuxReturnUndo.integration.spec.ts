import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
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

import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { resetClapAuxReturnWitnesses } from '../clapAuxReturn/resetClapAuxReturnWitnesses';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const route = {
    sourceTrackId: 'keys',
    deviceId: 'instrument',
    busId: 'return',
    pluginId: 'clap-harness',
    direction: 'output',
    portId: 12,
} as const;

type SavedReturnEntry = Record<
    'action' | 'inverseAction' | 'redoAction',
    { payload: { route: Record<string, unknown> | null; expectedRoute: Record<string, unknown> | null } }
>;

describe('CLAP auxiliary return history', () => {
    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('CLAP auxiliary return history');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        fillCommandRegisteredPorts();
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
                            name: 'Harness',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'clap-harness',
                            externalInstanceId: 'loaded-a',
                        },
                    ],
                },
                createTrack({ id: 'return', name: 'Return', kind: 'bus' }),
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
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits only the stable edge to the document and replays its exact inverse', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        expect(getClapAuxReturn()).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });

        await undo();
        expect(getClapAuxReturn()).toBeNull();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route: null });

        await redo();
        expect(getClapAuxReturn()).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    it('refuses a project import containing a live CLAP witness before replacing the open route', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const current = getCrdtDoc('root');
        const importData = {
            version: 1,
            meta: {
                name: 'Imported song',
                createdAt: 0,
                updatedAt: 0,
                keyRoot: 0,
                scaleName: 'Major',
                tuning: { name: 'Equal temperament', frequencies: [] },
            },
            arrangement: { tracks: [] },
            clapAuxReturn: route,
        };
        const stableTransaction = runProjectLoadTransaction();
        const stablePreparation = vi.spyOn(stableTransaction, 'prepare').mockResolvedValue(false);

        await expect(applyImportedProjectData({ data: importData, transaction: stableTransaction })).resolves.toBe(
            false
        );

        expect(stablePreparation).toHaveBeenCalledExactlyOnceWith();
        expect(getCrdtDoc('root')).toBe(current);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });

        const malformedTransaction = runProjectLoadTransaction();
        const malformedPreparation = vi.spyOn(malformedTransaction, 'prepare').mockResolvedValue(false);
        const withRuntimeWitness = {
            ...importData,
            clapAuxReturn: { ...route, instanceId: 'synthetic-instance', layoutWitness: '57' },
        };

        await expect(
            applyImportedProjectData({ data: withRuntimeWitness, transaction: malformedTransaction })
        ).resolves.toBe(false);

        expect(malformedPreparation).not.toHaveBeenCalled();
        expect(getCrdtDoc('root')).toBe(current);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    async function hydrateSavedReturn(corrupt?: (entry: SavedReturnEntry) => void): Promise<void> {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const saved = await vi.waitFor(() => {
            const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
            expect(raw).toContain('setClapAuxReturn');
            return raw;
        });
        const mirror = JSON.parse(saved ?? '{}');
        expect(mirror.past).toHaveLength(1);
        expect(mirror.past[0]).toMatchObject({
            action: { type: 'setClapAuxReturn', payload: { route, expectedRoute: null } },
            inverseAction: { type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } },
            redoAction: { type: 'setClapAuxReturn', payload: { route, expectedRoute: null } },
        });
        corrupt?.(mirror.past[0]);

        clearUndoHistory();
        clearHandlerRegistry();
        sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(mirror));
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    }

    it('admits and replays a matching saved inverse and redo', async () => {
        await hydrateSavedReturn();

        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route: null });
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    it.each(['inverseAction', 'redoAction'] as const)(
        'refuses a saved entry with a different %s',
        async (corruption) => {
            await hydrateSavedReturn((entry) => {
                entry[corruption].payload.route = { ...route, portId: 13 };
            });

            await undo();
            expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
            expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        }
    );

    it.each([
        { action: 'action', field: 'route' },
        { action: 'inverseAction', field: 'expectedRoute' },
        { action: 'redoAction', field: 'route' },
    ] as const)('refuses synthetic runtime fields in saved $action payload $field', async ({ action, field }) => {
        await hydrateSavedReturn((entry) => {
            entry[action].payload[field] = { ...route, instanceId: 'synthetic-instance', layoutWitness: '57' };
        });

        expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    it('refuses an invalid declared port even when the saved route tuple agrees', async () => {
        await hydrateSavedReturn(({ action, inverseAction, redoAction }) => {
            const invalid = { ...route, portId: 0xffffffff };
            action.payload.route = invalid;
            inverseAction.payload.expectedRoute = invalid;
            redoAction.payload.route = invalid;
        });

        expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ route });
    });

    it.each(['rolling playback', 'a pending or closing recording'])(
        'leaves the edge absent during %s',
        async (state) => {
            transportStore.set({ ...defaultTransportState, isPlaying: state === 'rolling playback' });
            recordingStartStore.set(state === 'a pending or closing recording');
            await expect(
                executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } })
            ).rejects.toThrow();
            expect(getClapAuxReturn()).toBeNull();
            expect(getCrdtDoc('root')?.clapAuxReturn).toBeUndefined();
        }
    );
});
