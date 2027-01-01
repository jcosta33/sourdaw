import { change, clone, getConflicts, merge, type Doc } from '@automerge/automerge';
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
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ClapAuxReturn } from '../../events/routingAppActions';
import {
    clapAuxReturnStore,
    readClapAuxReturnRowIds,
    readPersistedClapAuxReturn,
} from '../../stores/clapAuxReturnStore';
import { readClapAuxReturnWitness } from '../../stores/clapAuxReturnWitnessStore';
import { getClapAuxReturn } from '../clapAuxReturn/getClapAuxReturn';
import { prepareLiveClapAuxReturnRemoval } from '../clapAuxReturn/prepareLiveClapAuxReturnRemoval';
import { rememberClapAuxReturnWitness } from '../clapAuxReturn/rememberClapAuxReturnWitness';
import { resetClapAuxReturnWitnesses } from '../clapAuxReturn/resetClapAuxReturnWitnesses';

fillCommittedLoopSlotsPort();

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    captureLiveClapAuxReturnRemoval: vi.fn(),
}));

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

/** A peer change arrives after the handler(s) wrote their pending edits but before commit validates. */
function hydratePeerDuringCommit(
    buildPeer: (current: Doc<Record<string, unknown>>) => Doc<Record<string, unknown>>
): void {
    const runWithTransaction = automergeStorage.runWithAutomergeStorageTransaction;
    const transactionSpy = vi
        .spyOn(automergeStorage, 'runWithAutomergeStorageTransaction')
        .mockImplementation((...args) => {
            const transaction = runWithTransaction(...args);
            const current = getCrdtDoc('root');
            if (!current) {
                throw new Error('Expected the root document');
            }
            hydratePeer(buildPeer(current));
            transactionSpy.mockRestore();
            return transaction;
        });
}

async function selectInPeer(shared: Doc<Record<string, unknown>>, actor: string, selection: ClapAuxReturn) {
    hydratePeer(clone(shared, { actor }));
    await executeAppAction(
        { type: 'setClapAuxReturn', payload: { route: selection, expectedRoute: null } },
        { skipUndo: true }
    );
    expect(getClapAuxReturn(selection.busId)).toEqual(selection);
    return currentRouteDocument();
}

function prepareRollingProjectRemoval() {
    const witness = { instanceId: 'loaded-a', layoutWitness: '57', name: 'Return A' };
    rememberClapAuxReturnWitness(route, witness);
    transportStore.set({ ...defaultTransportState, isPlaying: true });
    return prepareLiveClapAuxReturnRemoval(route, {
        route,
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

describe('CLAP auxiliary return history', () => {
    beforeEach(() => {
        automergeStorage.configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('CLAP auxiliary return history');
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
        automergeStorage.configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('publishes only after the callback acknowledgement and keeps rolling Undo blocked', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });
        const siblingOwners = readClapAuxReturnRowIds(currentRouteDocument(), second);
        const { remove, receipt } = stubRollingRemoval();
        const acknowledgement = Promise.withResolvers<Awaited<ReturnType<Removal>>>();
        remove.mockReturnValueOnce(acknowledgement.promise);
        const prepared = prepareRollingProjectRemoval();
        if ('reason' in prepared) {
            throw new Error(prepared.reason);
        }

        const disconnect = executeAppAction(prepared.action);
        await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
        expect(currentRouteDocument().clapAuxReturn).toEqual(both);
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        acknowledgement.resolve({ outcome: 'disconnected', receipt });
        await disconnect;
        expect(readPersistedClapAuxReturn()).toEqual(second);
        expect(readClapAuxReturnRowIds(currentRouteDocument(), second)).toEqual(siblingOwners);
        expect(receipt.saved).toHaveBeenCalledOnce();
        await undo();
        expect(readPersistedClapAuxReturn()).toEqual(second);
        transportStore.set(defaultTransportState);
        await undo();
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
    });

    it('keeps old project intent and asks the runtime to reconcile an aborted publication', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const { remove, receipt } = stubRollingRemoval();
        const prepared = prepareRollingProjectRemoval();
        if ('reason' in prepared) {
            throw new Error(prepared.reason);
        }

        await executeAppAction(prepared.action, { shouldCommit: () => false });
        expect(currentRouteDocument().clapAuxReturn).toEqual(firstOnly);
        expect(remove).toHaveBeenCalledOnce();
        expect(receipt.saved).not.toHaveBeenCalled();
        expect(receipt.unsaved).toHaveBeenCalledOnce();
    });

    it('removes an admitted legacy singleton row through the same command', async () => {
        hydratePeer(
            change(clone(currentRouteDocument()), (draft) => {
                draft.clapAuxReturn = { route };
            })
        );
        expect(readPersistedClapAuxReturn()).toEqual(route);
        const { receipt } = stubRollingRemoval();
        const prepared = prepareRollingProjectRemoval();
        if ('reason' in prepared) {
            throw new Error(prepared.reason);
        }

        await executeAppAction(prepared.action);
        expect(readPersistedClapAuxReturn()).toBeUndefined();
        expect(currentRouteDocument().clapAuxReturn).toEqual(noReturns);
        expect(receipt.saved).toHaveBeenCalledOnce();
    });

    it('refuses rolling removal of concurrent legacy slots without erasing either owner', () => {
        const shared = currentRouteDocument();
        const first = change(clone(shared, { actor: firstActor }), (draft) => {
            draft.clapAuxReturn = { route };
        });
        const other = change(clone(shared, { actor: secondActor }), (draft) => {
            draft.clapAuxReturn = { route: second };
        });
        hydratePeer(merge(first, other));
        const before = currentRouteDocument();
        const alternatives = getConflicts(before, 'clapAuxReturn');
        expect(Object.values(alternatives ?? {})).toHaveLength(2);
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        const { remove } = stubRollingRemoval();

        expect(prepareRollingProjectRemoval()).toEqual({ reason: expect.any(String) });
        expect(remove).not.toHaveBeenCalled();
        expect(currentRouteDocument()).toBe(before);
        expect(getConflicts(currentRouteDocument(), 'clapAuxReturn')).toEqual(alternatives);
    });

    it('requires Stop if removal would promote a suppressed saved Bus', async () => {
        const shared = currentRouteDocument();
        const competing = { ...second, portId: route.portId };
        const first = await selectInPeer(shared, firstActor, route);
        const other = await selectInPeer(shared, secondActor, competing);
        hydratePeer(merge(clone(first), other));
        expect(readPersistedClapAuxReturn()).toEqual(route);
        const { remove } = stubRollingRemoval();

        expect(prepareRollingProjectRemoval()).toEqual({
            reason: expect.stringContaining('selects another saved CLAP return'),
        });
        expect(remove).not.toHaveBeenCalled();
        expect(currentRouteDocument().clapAuxReturn).toBeDefined();
    });

    it('refuses a winning visible Bus after a losing nested peer row appears in the same lineage', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: null } });
        type RouteDocument = { clapAuxReturn: { routesByBusId: Record<string, ClapAuxReturn> } };
        const shared = getCrdtDoc<RouteDocument>('root');
        if (!shared) {
            throw new Error('Expected a committed root document');
        }
        const peer = (actor: string, portId: number) =>
            change(clone(shared, { actor }), (draft) => {
                draft.clapAuxReturn.routesByBusId.return = { ...route, portId };
            });
        const winner = peer(secondActor, route.portId);
        const loser = peer(firstActor, 97);
        hydratePeer(winner);
        const previous = readClapAuxReturnRowIds(currentRouteDocument(), route);
        const { remove } = stubRollingRemoval();
        const prepared = prepareRollingProjectRemoval();
        if ('reason' in prepared) {
            throw new Error(prepared.reason);
        }
        const merged = merge(clone(winner), loser);
        hydratePeer(merged);
        expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        expect(readClapAuxReturnRowIds(currentRouteDocument(), route)).toEqual(previous);
        expect(Object.keys(getConflicts(merged.clapAuxReturn.routesByBusId, 'return') ?? {})).toHaveLength(2);

        await expect(executeAppAction(prepared.action)).rejects.toThrow('The selected CLAP return changed');
        expect(remove).not.toHaveBeenCalled();
        expect(getCrdtDoc<RouteDocument>('root')).toBe(merged);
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

    it.each([
        ['disconnect', null],
        ['replacement', { ...route, portId: second.portId }],
    ] as const)(
        'undoes and redoes the winning Bus %s without authorizing a fresh duplicate',
        async (_, replacement) => {
            const competing = { ...second, portId: route.portId };
            const shared = currentRouteDocument();
            const first = await selectInPeer(shared, firstActor, route);
            const other = await selectInPeer(shared, secondActor, competing);
            hydratePeer(merge(clone(first), other));
            const original = { routesByBusId: { [route.busId]: route, [competing.busId]: competing } };
            const siblingRowIds = readClapAuxReturnRowIds(currentRouteDocument(), competing);
            expect(siblingRowIds).toHaveLength(1);
            expect(clapAuxReturnStore.value).toEqual(original);
            expect(readPersistedClapAuxReturn()).toEqual(route);

            await executeAppAction({ type: 'setClapAuxReturn', payload: { route: replacement, expectedRoute: route } });
            const changedSelection = replacement ? [replacement, competing] : competing;
            expect(readPersistedClapAuxReturn()).toEqual(changedSelection);
            expect(readClapAuxReturnRowIds(currentRouteDocument(), competing)).toEqual(siblingRowIds);
            const recorded = undoHistoryStore.value?.past.at(-1);
            if (recorded?.kind !== 'action' || !recorded.inverseAction) {
                throw new Error('Expected the recorded winning Bus inverse');
            }
            await expect(executeAppAction(recorded.inverseAction)).rejects.toThrow();

            await undo();
            expect(readPersistedClapAuxReturn()).toEqual(route);
            expect(clapAuxReturnStore.value).toEqual(original);
            expect(readClapAuxReturnRowIds(currentRouteDocument(), competing)).toEqual(siblingRowIds);
            expect(readClapAuxReturnWitness(competing)).toBeUndefined();

            await redo();
            expect(readPersistedClapAuxReturn()).toEqual(changedSelection);
            expect(readClapAuxReturnRowIds(currentRouteDocument(), competing)).toEqual(siblingRowIds);
        }
    );

    it('replays the winning Bus disconnect in a real grouped Undo and Redo', async () => {
        const competing = { ...second, portId: route.portId };
        const unrelated = { ...second, busId: 'third' };
        const shared = currentRouteDocument();
        const first = await selectInPeer(shared, firstActor, route);
        const other = await selectInPeer(shared, secondActor, competing);
        hydratePeer(merge(clone(first), other));
        const original = { routesByBusId: { [route.busId]: route, [competing.busId]: competing } };

        const result = await executeAppActionBatch(
            [
                { type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } },
                { type: 'setClapAuxReturn', payload: { route: unrelated, expectedRoute: null } },
            ],
            { groupId: 'paired-return-edit', groupLabel: 'Change both Bus inputs' }
        );
        expect(result.status).toBe('committed');
        expect(readPersistedClapAuxReturn()).toEqual([competing, unrelated]);

        await undo();
        expect(readPersistedClapAuxReturn()).toEqual(route);
        expect(clapAuxReturnStore.value).toEqual(original);
        await redo();
        expect(readPersistedClapAuxReturn()).toEqual([competing, unrelated]);
    });

    it.each(['refresh', 'replace'])(
        'keeps a newly selected live promoted Bus after %s of the captured intent',
        async (edit) => {
            const competing = { ...second, portId: route.portId };
            const shared = currentRouteDocument();
            const first = await selectInPeer(shared, firstActor, route);
            const other = await selectInPeer(shared, secondActor, competing);
            hydratePeer(merge(clone(first), other));
            await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
            expect(readPersistedClapAuxReturn()).toEqual(competing);

            if (edit === 'refresh') {
                rememberClapAuxReturnWitness(competing, {
                    instanceId: 'loaded-a',
                    layoutWitness: '57',
                    name: 'Return',
                });
            } else {
                await executeAppAction(
                    { type: 'setClapAuxReturn', payload: { route: null, expectedRoute: competing } },
                    { skipUndo: true }
                );
                await executeAppAction(
                    { type: 'setClapAuxReturn', payload: { route: competing, expectedRoute: null } },
                    { skipUndo: true }
                );
            }

            await undo();
            expect(readPersistedClapAuxReturn()).toEqual(competing);
            expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { [competing.busId]: competing } });
        }
    );

    it('requires an original sibling witness for exceptional Undo after history reload', async () => {
        const competing = { ...second, portId: route.portId };
        const shared = currentRouteDocument();
        const first = await selectInPeer(shared, firstActor, route);
        const other = await selectInPeer(shared, secondActor, competing);
        hydratePeer(merge(clone(first), other));
        clearUndoHistory();
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });

        const saved = await vi.waitFor(() => {
            const history = sessionStorage.getItem(UNDO_SESSION_KEY);
            if (!history) {
                throw new Error('Waiting for the disconnect history to be mirrored');
            }
            expect(history).toContain('Disconnect CLAP auxiliary return');
            return history;
        });
        clearUndoHistory();
        clearHandlerRegistry();
        sessionStorage.setItem(UNDO_SESSION_KEY, saved);
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        await undo();
        expect(readPersistedClapAuxReturn()).toEqual(competing);
        expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { [competing.busId]: competing } });
    });

    it('refuses Undo when a collaborator chose the vacant port after the disconnect', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
        const competing = { ...second, portId: route.portId };
        await executeAppAction(
            { type: 'setClapAuxReturn', payload: { route: competing, expectedRoute: null } },
            { skipUndo: true }
        );

        await undo();
        expect(readPersistedClapAuxReturn()).toEqual(competing);
        expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { [competing.busId]: competing } });
    });

    it.each([false, true])(
        'keeps a legacy disconnect when its peer selects an independent port with actor swap %s',
        async (swap) => {
            mutateCrdtDoc({
                id: 'root',
                changeFn: (doc) => {
                    doc.clapAuxReturn = { route };
                },
            });
            const shared = currentRouteDocument();
            hydratePeer(clone(shared, { actor: swap ? secondActor : firstActor }));
            expect(readPersistedClapAuxReturn()).toEqual(route);
            await executeAppAction({ type: 'setClapAuxReturn', payload: { route: null, expectedRoute: route } });
            const removed = currentRouteDocument();
            expect(readPersistedClapAuxReturn()).toBeUndefined();
            const added = await selectInPeer(shared, swap ? firstActor : secondActor, second);
            expect(readPersistedClapAuxReturn()).toEqual([route, second]);

            for (const merged of [merge(clone(removed), added), merge(clone(added), removed)]) {
                hydratePeer(merged);
                expect(readPersistedClapAuxReturn()).toEqual(second);
                expect(clapAuxReturnStore.value).toEqual({ routesByBusId: { [second.busId]: second } });
            }

            await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
            expect(readPersistedClapAuxReturn()).toEqual([route, second]);
        }
    );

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

        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ ...both, route });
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

    it('refuses a same-bus peer route that arrives after the local edit is admitted', async () => {
        const peerRoute = { ...route, portId: 7 };
        const runWithTransaction = automergeStorage.runWithAutomergeStorageTransaction;
        const transactionSpy = vi
            .spyOn(automergeStorage, 'runWithAutomergeStorageTransaction')
            .mockImplementation((...args) => {
                const transaction = runWithTransaction(...args);
                // The handler has written its pending edit; a peer change arrives before commit.
                const current = getCrdtDoc('root');
                if (!current) {
                    throw new Error('Expected the root document');
                }
                const peer = change(clone(current), (draft) => {
                    draft.clapAuxReturn = { routesByBusId: { return: peerRoute } };
                });
                hydratePeer(peer);
                transactionSpy.mockRestore();
                return transaction;
            });

        await expect(
            executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } })
        ).rejects.toThrow();
        expect(getClapAuxReturn('return')).toEqual(peerRoute);
        expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual({ routesByBusId: { return: peerRoute } });
    });

    it('refuses the batch edit when a trailing same-bus action is an idempotent no-op', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const historyBefore = structuredClone(undoHistoryStore.value);
        const next = { ...route, portId: 9 };
        const peerRoute = { ...route, portId: 7 };
        let injected = false;
        const hydratePeerBeforeCommit = (): void => {
            if (injected) {
                return;
            }
            injected = true;
            const current = getCrdtDoc('root');
            if (!current) {
                throw new Error('Expected the root document');
            }
            hydratePeer(
                change(clone(current), (draft) => {
                    draft.clapAuxReturn = { routesByBusId: { return: peerRoute } };
                })
            );
        };

        const result = await executeAppActionBatch(
            [
                { type: 'setClapAuxReturn', payload: { route: next, expectedRoute: route } },
                { type: 'setClapAuxReturn', payload: { route: next, expectedRoute: next } },
            ],
            { groupId: 'trailing-idempotent-return', onProjectCommitPrepared: hydratePeerBeforeCommit }
        );

        expect(result.status).toBe('conflicted');
        expect(getClapAuxReturn('return')).toEqual(peerRoute);
        expect(undoHistoryStore.value).toEqual(historyBefore);
    });

    it('refuses a legacy cross-Bus replacement when a peer edited the old Bus before commit', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const peerRoute = { ...route, portId: 5 };
        hydratePeerDuringCommit((current) =>
            change(clone(current), (draft) => {
                draft.clapAuxReturn = { routesByBusId: { return: peerRoute } };
            })
        );

        await expect(
            executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: route } })
        ).rejects.toThrow();
        expect(getClapAuxReturn('return')).toEqual(peerRoute);
        expect(getClapAuxReturn('return-b')).toBeNull();
    });

    it('refuses a legacy cross-Bus replacement when a peer edited the new Bus before commit', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });
        const peerRoute = { ...second, portId: 8 };
        hydratePeerDuringCommit((current) =>
            change(clone(current), (draft) => {
                draft.clapAuxReturn = { routesByBusId: { return: route, 'return-b': peerRoute } };
            })
        );

        await expect(
            executeAppAction({ type: 'setClapAuxReturn', payload: { route: second, expectedRoute: route } })
        ).rejects.toThrow();
        expect(getClapAuxReturn('return')).toEqual(route);
        expect(getClapAuxReturn('return-b')).toEqual(peerRoute);
    });

    it('commits two legacy cross-Bus replacements in one batch and checks both buses at the final state', async () => {
        await executeAppAction({ type: 'setClapAuxReturn', payload: { route, expectedRoute: null } });

        const result = await executeAppActionBatch(
            [
                { type: 'setClapAuxReturn', payload: { route: second, expectedRoute: route } },
                { type: 'setClapAuxReturn', payload: { route, expectedRoute: second } },
            ],
            { groupId: 'legacy-cross-bus-round-trip' }
        );

        expect(result.status).toBe('committed');
        expect(getCrdtDoc('root')?.clapAuxReturn).toEqual(firstOnly);
    });
});
