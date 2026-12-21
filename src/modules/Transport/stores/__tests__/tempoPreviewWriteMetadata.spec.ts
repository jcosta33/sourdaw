import { change, from, toJS, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    AutomergeStorageWriteConflictError,
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { setTempo } from '../../useCases/setTempo';
import { tempoMapStore, type TempoMapStoreState } from '../tempoMapStore';
import { runWithTempoWriteIntent } from '../tempoWriteIntent';
import { defaultTransportState, transportStore, type TransportState } from '../transportStore';

type RootDocument = Record<string, unknown> & { transport: TransportState; tempoMap: TempoMapStoreState };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

let live: Doc<RootDocument>;

const plain = (value: Doc<RootDocument>): RootDocument => toJS(value);

const writeTempoSequence = (): void => {
    setTempo({ bpm: 240, tempoChangeId: null });
    setTempo({ bpm: 180, tempoChangeId: null });
    setTempo({ bpm: 130, tempoChangeId: 'a' });
    setTempo({ bpm: 160, tempoChangeId: 'b' });
    setTempo({ bpm: 140, tempoChangeId: 'a' });
};

describe('tempo writes inside a command preview over a hooked store', () => {
    beforeEach(() => {
        Container.clear();
        live = from<RootDocument>({
            transport: { ...defaultTransportState, tempo: 120 },
            tempoMap: {
                changes: [
                    { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'b', beat: 8, tempo: 150, curve: 'instant' },
                ],
            },
        });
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
        transportStore.hydrate();
        tempoMapStore.hydrate();
    });

    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    it('previews repeated base and tempo-map writes to the document a commit produces, then releases cleanly', () => {
        const before = plain(live);
        const preview = createAutomergeStoragePreview(new Map([['root', live]]));
        let previewed: Readonly<Record<string, unknown>> | undefined;
        try {
            preview.scope(writeTempoSequence);
            previewed = preview.getDocument('root');
        } finally {
            preview.release();
        }

        expect(previewed).toMatchObject({
            transport: { tempo: 180 },
            tempoMap: {
                changes: [
                    { id: 'a', tempo: 140 },
                    { id: 'b', tempo: 160 },
                ],
            },
        });
        // Releasing leaves the live document, the projections and the pending queue as they were.
        expect(plain(live)).toEqual(before);
        expect(transportStore.value?.tempo).toBe(120);
        flushAutomergeStorageWrites();
        expect(plain(live)).toEqual(before);

        runWithAutomergeStorageTransaction(undefined, writeTempoSequence).commit();
        flushAutomergeStorageWrites();
        const committed = plain(live);
        expect(previewed?.transport).toEqual(committed.transport);
        expect(previewed?.tempoMap).toEqual(committed.tempoMap);
    });

    it.each([
        { name: 'base tempo', tempoChangeId: null, expectedBpm: 99 },
        { name: 'tempo-map change', tempoChangeId: 'a', expectedBpm: 99 },
    ])('refuses a stale $name intent in a preview as a commit does', ({ tempoChangeId, expectedBpm }) => {
        const writeStale = (): void =>
            runWithTempoWriteIntent({ tempoChangeId, expectedBpm, bpm: 240 }, () => {
                if (tempoChangeId === null) {
                    transportStore.set({ ...transportStore.value!, tempo: 240 });
                } else {
                    tempoMapStore.set({
                        changes: tempoMapStore.value!.changes.map((entry) =>
                            entry.id === tempoChangeId ? { ...entry, tempo: 240 } : entry
                        ),
                    });
                }
            });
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
