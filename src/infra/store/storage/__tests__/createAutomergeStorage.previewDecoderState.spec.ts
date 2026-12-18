import { change, clone, from, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '../createAutomergeStorage';

type RootDocument = Record<string, unknown>;
type Slot = { readonly label: string; readonly mirror?: string };

/**
 * A stateful adapter: its decoder remembers the label it last decoded, like a
 * decode mirror, and its writes read that mirror back into the document.
 */
function createStatefulAdapter(slotKey: string) {
    const decoder = { remembered: 'live-initial' };
    const storage = createAutomergeStorage<Slot>('root', slotKey, {
        mutateCrdt: ({ doc, key, value }) => {
            doc[key] = { label: value.label, mirror: decoder.remembered };
        },
        decoderState: {
            capture: () => decoder.remembered,
            restore: (state: string) => {
                decoder.remembered = state;
            },
        },
        fromCrdt: (value) => {
            decoder.remembered = `decoded:${value.label}`;
            return value;
        },
    });
    return { decoder, storage };
}

function documentWith(slotKey: string, label: string): Doc<RootDocument> {
    return from<RootDocument>({ [slotKey]: { label } });
}

describe('createAutomergeStorage preview scope decoder state', () => {
    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('restores a stateful adapter after a preview read changes its decoder state', () => {
        const { decoder, storage } = createStatefulAdapter('decoder-state-restored');
        const preview = createAutomergeStoragePreview(new Map([['root', documentWith('decoder-state-restored', 'p')]]));

        const previewValue = preview.scope(() => storage.get());

        expect(previewValue).toEqual({ label: 'p' });
        expect(decoder.remembered).toBe('live-initial');
        preview.release();
    });

    it('restores a stateful adapter when the scoped callback throws', () => {
        const { decoder, storage } = createStatefulAdapter('decoder-state-thrown');
        const preview = createAutomergeStoragePreview(new Map([['root', documentWith('decoder-state-thrown', 'p')]]));

        expect(() =>
            preview.scope(() => {
                storage.get();
                expect(decoder.remembered).toBe('decoded:p');
                throw new Error('callback failed');
            })
        ).toThrow('callback failed');

        expect(decoder.remembered).toBe('live-initial');
        preview.release();
    });

    it('lets a later scope of the same preview continue from the state its earlier scope left', () => {
        const { decoder, storage } = createStatefulAdapter('decoder-state-continued');
        const preview = createAutomergeStoragePreview(
            new Map([['root', documentWith('decoder-state-continued', 'p')]])
        );

        preview.scope(() => storage.get());
        const stateSeenByLaterScope = preview.scope(() => decoder.remembered);

        expect(stateSeenByLaterScope).toBe('decoded:p');
        expect(decoder.remembered).toBe('live-initial');
        preview.release();
    });

    it('keeps a second preview from inheriting the first preview decoder state', () => {
        const { decoder, storage } = createStatefulAdapter('decoder-state-isolated');
        const first = createAutomergeStoragePreview(new Map([['root', documentWith('decoder-state-isolated', 'p1')]]));
        const second = createAutomergeStoragePreview(new Map([['root', documentWith('decoder-state-isolated', 'p2')]]));

        first.scope(() => storage.get());
        const stateSeenBySecond = second.scope(() => decoder.remembered);

        expect(stateSeenBySecond).toBe('live-initial');
        first.release();
        second.release();
    });

    it('lets a nested scope of the same preview see the outer scope progress', () => {
        const { decoder, storage } = createStatefulAdapter('decoder-state-nested');
        const preview = createAutomergeStoragePreview(new Map([['root', documentWith('decoder-state-nested', 'p')]]));

        // The earlier scope leaves a stored preview state; a nested entry that swapped
        // again would install it over the outer scope's newer state.
        preview.scope(() => storage.get());
        const seenByNestedScope = preview.scope(() => {
            decoder.remembered = 'outer-progress';
            return preview.scope(() => decoder.remembered);
        });

        expect(seenByNestedScope).toBe('outer-progress');
        expect(decoder.remembered).toBe('live-initial');
        preview.release();
    });

    it('writes live data from the live mirror after a preview decoded another document', () => {
        const slotKey = 'decoder-state-live-write';
        const { storage } = createStatefulAdapter(slotKey);
        let liveDocument = documentWith(slotKey, 'live');
        configureAutomergeStoragePort({
            getDoc: () => liveDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
            },
        });
        storage.hydrate?.();
        const preview = createAutomergeStoragePreview(new Map([['root', documentWith(slotKey, 'p')]]));
        preview.scope(() => storage.get());
        preview.release();

        storage.set({ label: 'written' });
        flushAutomergeStorageWrites();

        expect(liveDocument[slotKey]).toEqual({ label: 'written', mirror: 'decoded:live' });
    });

    it('restores decoderState when a committed transaction rolls back and refreshes it on valid publish', () => {
        const slotKey = 'decoder-state-transaction-rollback';
        const { decoder, storage } = createStatefulAdapter(slotKey);
        let liveDocument = documentWith(slotKey, 'live');
        configureAutomergeStoragePort({
            getDoc: () => liveDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
            },
        });
        storage.hydrate?.();
        expect(decoder.remembered).toBe('decoded:live');

        const rejected = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ label: 'rejected' });
        });
        rejected.validateDocument('root', () => {
            decoder.remembered = 'mutated-during-change';
            return 'reject commit';
        });

        expect(() => rejected.commit()).toThrow('reject commit');
        expect(decoder.remembered).toBe('decoded:live');
        rejected.abort();
        expect(decoder.remembered).toBe('decoded:live');
        expect(liveDocument[slotKey]).toEqual({ label: 'live' });

        const accepted = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ label: 'published' });
        });
        accepted.validateDocument('root', () => null);
        accepted.commit();

        expect(liveDocument[slotKey]).toEqual({ label: 'published', mirror: 'decoded:live' });
        expect(decoder.remembered).toBe('decoded:published');
    });

    it('refreshes preview decoderState via onPublished without leaking to live', () => {
        const slotKey = 'decoder-state-preview-write-on-published';
        const { decoder, storage } = createStatefulAdapter(slotKey);
        let liveDocument = documentWith(slotKey, 'live');
        configureAutomergeStoragePort({
            getDoc: () => liveDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
            },
        });
        storage.hydrate?.();
        expect(decoder.remembered).toBe('decoded:live');

        const preview = createAutomergeStoragePreview(new Map([['root', documentWith(slotKey, 'p1')]]));
        preview.scope(() => {
            expect(storage.get()).toEqual({ label: 'p1' });
            expect(decoder.remembered).toBe('decoded:p1');
            storage.set({ label: 'p2' });
            expect(decoder.remembered).toBe('decoded:p2');
        });

        expect(decoder.remembered).toBe('decoded:live');
        expect(liveDocument[slotKey]).toEqual({ label: 'live' });
        expect(preview.scope(() => decoder.remembered)).toBe('decoded:p2');
        preview.release();
    });

    it('restores preview decoderState when a preview write throws', () => {
        const slotKey = 'decoder-state-preview-write-throw';
        const decoder = { remembered: 'live-initial' };
        const storage = createAutomergeStorage<Slot>('root', slotKey, {
            mutateCrdt: () => {
                decoder.remembered = 'dirty-during-preview-write';
                throw new Error('preview write failed');
            },
            decoderState: {
                capture: () => decoder.remembered,
                restore: (state: string) => {
                    decoder.remembered = state;
                },
            },
            fromCrdt: (value) => {
                decoder.remembered = `decoded:${value.label}`;
                return value;
            },
        });
        let liveDocument = documentWith(slotKey, 'live');
        configureAutomergeStoragePort({
            getDoc: () => liveDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
            },
        });
        storage.hydrate?.();
        expect(decoder.remembered).toBe('decoded:live');

        const preview = createAutomergeStoragePreview(new Map([['root', documentWith(slotKey, 'p1')]]));
        preview.scope(() => {
            expect(storage.get()).toEqual({ label: 'p1' });
            expect(decoder.remembered).toBe('decoded:p1');
            expect(() => storage.set({ label: 'boom' })).toThrow('preview write failed');
            expect(decoder.remembered).toBe('decoded:p1');
        });

        expect(decoder.remembered).toBe('decoded:live');
        preview.release();
    });

    it('refreshes preview decoderState via hydrateMissing when preview clears the slot', () => {
        const slotKey = 'decoder-state-preview-clear';
        const decoder = { remembered: 'live-initial' };
        const storage = createAutomergeStorage<Slot>('root', slotKey, {
            decoderState: {
                capture: () => decoder.remembered,
                restore: (state: string) => {
                    decoder.remembered = state;
                },
            },
            fromCrdt: (value) => {
                decoder.remembered = `decoded:${value.label}`;
                return value;
            },
            hydrateMissing: () => {
                decoder.remembered = 'hydrated-missing';
                return { label: 'missing' };
            },
        });
        let liveDocument = documentWith(slotKey, 'live');
        configureAutomergeStoragePort({
            getDoc: () => liveDocument,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
            },
        });
        storage.hydrate?.();
        expect(decoder.remembered).toBe('decoded:live');

        const preview = createAutomergeStoragePreview(new Map([['root', documentWith(slotKey, 'p1')]]));
        preview.scope(() => {
            expect(storage.get()).toEqual({ label: 'p1' });
            expect(decoder.remembered).toBe('decoded:p1');
            storage.set(null);
            expect(decoder.remembered).toBe('hydrated-missing');
            expect(preview.getDocument('root')?.[slotKey]).toBeUndefined();
        });

        expect(decoder.remembered).toBe('decoded:live');
        expect(liveDocument[slotKey]).toEqual({ label: 'live' });
        preview.release();
    });

    it('refreshes decoderState during mutateDocValidated at onPublished and not beforePublication', () => {
        const slotKey = 'decoder-state-validated-timing';
        const { decoder, storage } = createStatefulAdapter(slotKey);
        let liveDocument = documentWith(slotKey, 'live');
        let activeDoc = liveDocument;
        let sawOnPublished = false;
        type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;
        const port: TestPort = {
            getDoc: () => activeDoc,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                liveDocument = change(liveDocument, (draft) => changeFn(draft));
                activeDoc = liveDocument;
            },
            mutateDocValidated: ({ changeFn, validateDocument, beforePublication, onPublished }) => {
                const candidate = change(clone(liveDocument), (draft) => changeFn(draft));
                validateDocument(candidate);
                activeDoc = candidate;
                try {
                    beforePublication();
                    expect(decoder.remembered).toBe('decoded:live');
                } finally {
                    activeDoc = liveDocument;
                }
                liveDocument = candidate;
                activeDoc = candidate;
                onPublished();
                sawOnPublished = true;
                expect(decoder.remembered).toBe('decoded:validated');
            },
        };
        configureAutomergeStoragePort(port);
        storage.hydrate?.();
        expect(decoder.remembered).toBe('decoded:live');

        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            storage.set({ label: 'validated' });
        });
        transaction.validateDocument('root', () => null);
        transaction.commit();

        expect(sawOnPublished).toBe(true);
        expect(decoder.remembered).toBe('decoded:validated');
        expect(liveDocument[slotKey]).toEqual({ label: 'validated', mirror: 'decoded:live' });
    });
});
