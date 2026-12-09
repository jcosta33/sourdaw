import { clone, getConflicts, merge, type Doc } from '@automerge/automerge';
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
    executeAppActionBatch,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { applyImportedProjectData, runProjectLoadTransaction } from '#/modules/Project/useCases';
import { defaultTransportState, recordingStartStore, transportStore } from '#/modules/Transport/stores';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import { clapAuxReturnStore, readPersistedClapAuxReturn } from '../../stores/clapAuxReturnStore';
import { readClapAuxReturnWitness } from '../../stores/clapAuxReturnWitnessStore';
import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { rememberClapAuxReturnWitness } from '../clapAuxReturn/rememberClapAuxReturnWitness';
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

const second = { ...route, busId: 'return-b', portId: 81 };
const firstOnly = { routesByBusId: { return: route } };
const both = { routesByBusId: { return: route, 'return-b': second } };
const noReturns = { routesByBusId: {} };

type SavedReturnEntry = Record<
    'action' | 'inverseAction' | 'redoAction',
    { payload: { route: Record<string, unknown> | null; expectedRoute: Record<string, unknown> | null } }
>;

const firstActor = '11111111111111111111111111111111';
const secondActor = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function currentRouteDocument() {
    const doc = getCrdtDoc('root');
    if (!doc) {
        throw new Error('Expected a committed CLAP route document');
    }
    return doc;
}

function hydratePeer(doc: Doc<Record<string, unknown>>): void {
    replaceCrdtDocInLineage({ id: 'root', doc });
    clapAuxReturnStore.hydrate();
}

async function selectInPeer(shared: Doc<Record<string, unknown>>, actor: string, selection: ClapAuxReturn) {
    hydratePeer(clone(shared, { actor }));
    await executeAppAction({ type: 'setClapAuxReturn', payload: { route: selection, expectedRoute: null } });
    expect(getClapAuxReturn(selection.busId)).toEqual(selection);
    return currentRouteDocument();
}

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
                createTrack({ id: 'return-b', name: 'Return B', kind: 'bus' }),
                createTrack({ id: 'third', name: 'Third Bus', kind: 'bus' }),
                {
                    ...createTrack({ id: 'other-keys', name: 'Other Keys', kind: 'midi', withoutDefaultDevice: true }),
                    devices: [
                        {
                            id: 'other-instrument',
                            name: 'Other instrument',
                            type: 'external-plugin',
                            bypassed: false,
                            parameterValues: {},
                            externalPluginId: 'clap-harness',
                            externalInstanceId: 'loaded-b',
                        },
                    ],
                },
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
        expect(getClapAuxReturn('return')).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);

        await undo();
        expect(getClapAuxReturn('return')).toBeNull();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(noReturns);

        await redo();
        expect(getClapAuxReturn('return')).toEqual(route);
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
    });

    it('keeps the first Bus when a second is set and replays a scoped disconnect', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(both);

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
        const remaining = { routesByBusId: { 'return-b': second } };
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(remaining);
        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(both);
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(remaining);
    });

    it.each([false, true])(
        'chooses the lower Bus for a duplicate port and retains the raw sibling with actor swap %s',
        async (swap) => {
            const unrelated = { ...second, busId: 'third' };
            const competing = { ...second, portId: route.portId };
            await executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: unrelated, expectedRoute: null },
            });
            const shared = currentRouteDocument();
            const first = await selectInPeer(shared, firstActor, swap ? competing : route);
            const other = await selectInPeer(shared, secondActor, swap ? route : competing);
            const raw = { routesByBusId: { return: route, 'return-b': competing, third: unrelated } };
            for (const merged of [merge(clone(first), other), merge(clone(other), first)]) {
                hydratePeer(merged);
                expect(getClapAuxReturn(route.busId)).toEqual(route);
                expect(getClapAuxReturn(competing.busId)).toBeNull();
                expect(getClapAuxReturn(unrelated.busId)).toEqual(unrelated);
                expect(readPersistedClapAuxReturn()).toEqual([route, unrelated]);
                expect(merged.clapAuxReturn).toEqual(raw);
                expect(clapAuxReturnStore.value).toEqual(raw);
            }
        }
    );

    it.each([false, true])('retains both concurrent distinct ports with actor swap %s', async (swap) => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await undo();
        const shared = currentRouteDocument();
        expect(shared.clapAuxReturn).toEqual(noReturns);
        const first = await selectInPeer(shared, firstActor, swap ? second : route);
        const other = await selectInPeer(shared, secondActor, swap ? route : second);
        for (const merged of [merge(clone(first), other), merge(clone(other), first)]) {
            hydratePeer(merged);
            expect(readPersistedClapAuxReturn()).toEqual([route, second]);
            expect(merged.clapAuxReturn).toEqual(both);
        }
    });

    it.each([false, true])(
        'keeps independent writes for an initially missing table with a legacy slot %s',
        async (legacy) => {
            if (legacy) {
                mutateCrdtDoc({
                    id: 'root',
                    changeFn: (doc) => {
                        doc.clapAuxReturn = { route: null };
                    },
                });
            }
            const shared = currentRouteDocument();
            const first = await selectInPeer(shared, firstActor, route);
            const other = await selectInPeer(shared, secondActor, second);
            const joined = merge(clone(other), first);
            hydratePeer(joined);
            expect(readPersistedClapAuxReturn()).toEqual([route, second]);
            expect(Object.values(getConflicts(joined, 'clapAuxReturn') ?? {})).toHaveLength(2);

            await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
            const edited = currentRouteDocument();
            expect(readPersistedClapAuxReturn()).toEqual(second);
            expect(Object.values(getConflicts(edited, 'clapAuxReturn') ?? {})).toEqual(
                expect.arrayContaining([noReturns, { routesByBusId: { 'return-b': second } }])
            );
            hydratePeer(merge(clone(edited), first));
            expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { 'return-b': second } });
        }
    );

    it('lets the unassigned Bus explicitly choose another port and replay that scoped edit', async () => {
        const competing = { ...second, portId: route.portId };
        const shared = currentRouteDocument();
        const first = await selectInPeer(shared, firstActor, route);
        const other = await selectInPeer(shared, secondActor, competing);
        hydratePeer(merge(clone(other), first));
        expect(getClapAuxReturn(competing.busId)).toBeNull();

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        await undo();
        expect(readPersistedClapAuxReturn()).toEqual(route);
        await redo();
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        expect(clapAuxReturnStore.value).toEqual(both);
    });

    it('requires fresh explicit selection before a suppressed return can reattach', async () => {
        const competing = { ...second, portId: route.portId };
        const shared = currentRouteDocument();
        const first = await selectInPeer(shared, firstActor, route);
        const other = await selectInPeer(shared, secondActor, competing);
        const witness = { instanceId: 'loaded-a', layoutWitness: '57', name: 'Aux' };
        rememberClapAuxReturnWitness(competing, witness);
        expect(readClapAuxReturnWitness(competing)).toBe(witness);
        hydratePeer(merge(clone(other), first));
        expect(getClapAuxReturn(competing.busId)).toBeNull();

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
        expect(getClapAuxReturn(competing.busId)).toEqual(competing);
        expect(readClapAuxReturnWitness(competing)).toBeUndefined();

        rememberClapAuxReturnWitness(competing, witness);
        expect(readClapAuxReturnWitness(competing)).toBe(witness);
    });

    it('decodes the old Automerge slot and migrates it on a subsequent paired save', async () => {
        mutateCrdtDoc({
            id: 'root',
            changeFn: (doc) => {
                doc.clapAuxReturn = { route };
            },
        });
        clapAuxReturnStore.hydrate();
        expect(getClapAuxReturn('return')).toEqual(route);
        expect(readPersistedClapAuxReturn()).toEqual(route);
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });

        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(both);
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
    });

    it('retains legacy cross-Bus replay only for the captured singleton', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: route } });
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ routesByBusId: { 'return-b': second } });
        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ routesByBusId: { 'return-b': second } });

        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await expect(
            executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: { ...second, busId: 'third' }, expectedRoute: second },
            })
        ).rejects.toThrow();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(both);
    });

    it('allows replacing a singleton whose Bus was deleted while reserving one with an existing Bus', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const reassignPort = { ...second, portId: route.portId };
        const retained = trackStore.value;
        expect(retained).toBeDefined();
        if (!retained) {
            throw new Error('Test fixture requires a track store');
        }
        const options = { replaceMissingSingleton: true };
        expect(getClapAuxReturn('return-b', options)).toBeNull();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);

        trackStore.set({ ...retained, tracks: retained.tracks.filter((track) => track.id !== route.busId) });
        const expectedRoute = getClapAuxReturn('return-b', options);
        expect(expectedRoute).toEqual(route);
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: reassignPort, expectedRoute } });

        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ routesByBusId: { 'return-b': reassignPort } });
    });

    it('replays a grouped scoped edit using its committed action prefix', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const moved = { ...second, portId: 82 };
        const result = await executeAppActionBatch(
            [
                { type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } },
                { type: 'setClapAuxReturn', payload: { route: moved, expectedRoute: second } },
            ],
            { groupId: 'paired-first-and-replace' }
        );
        const final = { routesByBusId: { return: route, 'return-b': moved } };
        expect(result.status).toBe('committed');
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(final);
        expect(getClapAuxReturn('return-b')).toEqual(moved);
        await undo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
        expect(getClapAuxReturn('return-b')).toBeNull();
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(final);
        expect(getClapAuxReturn('return-b')).toEqual(moved);
    });

    it('refuses duplicate ports, a second instrument, a third Bus and rolling edits without deleting the other return', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        for (const refused of [
            { ...second, portId: route.portId },
            { ...second, sourceTrackId: 'other-keys', deviceId: 'other-instrument' },
        ]) {
            await expect(
                executeAppAction({ type: 'setClapAuxReturn', payload: { route: refused, expectedRoute: null } })
            ).rejects.toThrow();
            expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
        }
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });
        await expect(
            executeAppAction({
                type: 'setClapAuxReturn',
                payload: { route: { ...route, busId: 'third', portId: 82 }, expectedRoute: null },
            })
        ).rejects.toThrow();

        transportStore.set({ ...defaultTransportState, isPlaying: true });
        await expect(
            executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: second } })
        ).rejects.toThrow();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(both);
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
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);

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
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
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
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(noReturns);
        await redo();
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
    });

    it.each(['inverseAction', 'redoAction'] as const)(
        'refuses a saved entry with a different %s',
        async (corruption) => {
            await hydrateSavedReturn((entry) => {
                entry[corruption].payload.route = { ...route, portId: 13 };
            });

            await undo();
            expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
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
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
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
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
    });

    it.each(['rolling playback', 'a pending or closing recording'])(
        'leaves the edge absent during %s',
        async (state) => {
            transportStore.set({ ...defaultTransportState, isPlaying: state === 'rolling playback' });
            recordingStartStore.set(state === 'a pending or closing recording');
            await expect(
                executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } })
            ).rejects.toThrow();
            expect(getClapAuxReturn('return')).toBeNull();
            expect(getCrdtDoc('root')?.clapAuxReturn).toBeUndefined();
        }
    );
});
