import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { type TakeLane } from '../../models/TakeLane';
import { takeLaneStore, type TakeLaneStoreState } from '../takeLaneStore';
import { runWithTakeLaneWriteIntent, type TakeLaneCompRegionPatch } from '../takeLaneWriteJournal';

type RootDocument = Record<string, unknown> & { takeLanes: TakeLaneStoreState };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

const baseLane: TakeLane = {
    id: 'lane-1',
    trackId: 'track-1',
    takes: [
        { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
        { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
        { id: 'take-c', clipId: 'clip-c', name: 'C', startBeat: 0, endBeat: 8, selected: false },
    ],
    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-a' }],
};

const addedLane: TakeLane = {
    id: 'lane-2',
    trackId: 'track-2',
    takes: [{ id: 'take-d', clipId: 'clip-d', name: 'D', startBeat: 0, endBeat: 4, selected: true }],
    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-d' }],
};

const intervalPatch: TakeLaneCompRegionPatch = {
    laneId: 'lane-1',
    trackId: 'track-1',
    startBeat: 2,
    endBeat: 4,
    expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }],
    replacement: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
};

let live: Doc<RootDocument>;

const plain = (value: Doc<RootDocument>): RootDocument => toJS(value);

const setLanes = (lanes: TakeLane[]): void => takeLaneStore.set({ lanes });

/**
 * Each `set` below journals a different operation family, so a preview that
 * replays every one of them reaches the journal replay for each.
 */
const writeLaneSequence = (): void => {
    // Field operations: the selected take moves from A to B.
    const selected = structuredClone(baseLane);
    selected.takes = selected.takes.map((take) => ({ ...take, selected: take.id === 'take-b' }));
    setLanes([selected]);

    // The comp-region intent applies its interval patch to the authority.
    const comped = structuredClone(selected);
    comped.activeCompRegions = [
        { startBeat: 0, endBeat: 2, takeId: 'take-a' },
        { startBeat: 2, endBeat: 4, takeId: 'take-b' },
        { startBeat: 4, endBeat: 8, takeId: 'take-a' },
    ];
    runWithTakeLaneWriteIntent({ kind: 'comp-region-interval', patch: intervalPatch }, () => setLanes([comped]));

    // A take rename, a lane insertion, then a take removal.
    const renamed = structuredClone(comped);
    renamed.takes = renamed.takes.map((take) => (take.id === 'take-c' ? { ...take, name: 'C renamed' } : take));
    setLanes([renamed, structuredClone(addedLane)]);
    const trimmed = structuredClone(renamed);
    trimmed.takes = trimmed.takes.filter((take) => take.id !== 'take-c');
    setLanes([trimmed, structuredClone(addedLane)]);
};

describe('take-lane writes inside a command preview over a journaled store', () => {
    beforeEach(() => {
        Container.clear();
        live = from<RootDocument>({ takeLanes: { lanes: [structuredClone(baseLane)] } });
        configureAutomergeStoragePort({
            getDoc: () => live,
            hasDoc: () => true,
            getSemanticMessage: () => undefined,
            mutateDoc: ({ changeFn }: Parameters<TestPort['mutateDoc']>[0]) => {
                live = change(live, (draft) => changeFn(draft));
            },
        });
        // Drop the module constructor's pre-backend seed before installing this document.
        resetAutomergeStorageProjections('root');
        takeLaneStore.hydrate();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('previews a journaled write sequence to the slot a commit produces, then releases cleanly', () => {
        const before = plain(live);
        const preview = createAutomergeStoragePreview(new Map([['root', live]]));
        let previewed: Readonly<Record<string, unknown>> | undefined;
        try {
            preview.scope(writeLaneSequence);
            previewed = preview.getDocument('root');
        } finally {
            preview.release();
        }

        // Releasing leaves the live document, the projection and the pending queue as they were.
        expect(plain(live)).toEqual(before);
        expect(takeLaneStore.value?.lanes).toEqual(before.takeLanes.lanes);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        flushAutomergeStorageWrites();
        expect(plain(live)).toEqual(before);

        runWithAutomergeStorageTransaction(undefined, writeLaneSequence).commit();
        flushAutomergeStorageWrites();
        const committed = plain(live).takeLanes;
        expect(committed.lanes.map((lane) => lane.id)).toEqual(['lane-1', 'lane-2']);
        expect(committed.lanes[0]?.activeCompRegions).toEqual([
            { startBeat: 0, endBeat: 2, takeId: 'take-a' },
            { startBeat: 2, endBeat: 4, takeId: 'take-b' },
            { startBeat: 4, endBeat: 8, takeId: 'take-a' },
        ]);
        expect(previewed?.takeLanes).toEqual(committed);
    });

    it('refuses a stale comp-region intent in a preview as a commit does', () => {
        const staleIntent = { ...intervalPatch, expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-c' }] };
        const comped = structuredClone(baseLane);
        comped.activeCompRegions = [
            { startBeat: 0, endBeat: 2, takeId: 'take-a' },
            { startBeat: 2, endBeat: 4, takeId: 'take-b' },
            { startBeat: 4, endBeat: 8, takeId: 'take-a' },
        ];
        const writeStale = (): void =>
            runWithTakeLaneWriteIntent({ kind: 'comp-region-interval', patch: staleIntent }, () => setLanes([comped]));
        const before = plain(live);

        const preview = createAutomergeStoragePreview(new Map([['root', live]]));
        try {
            expect(() => preview.scope(writeStale)).toThrow(AutomergeStorageWriteConflictError);
        } finally {
            preview.release();
        }

        const transaction = runWithAutomergeStorageTransaction(undefined, writeStale);
        try {
            expect(() => transaction.commit()).toThrow(AutomergeStorageWriteConflictError);
        } finally {
            transaction.abort();
        }
        expect(plain(live)).toEqual(before);
    });
});
