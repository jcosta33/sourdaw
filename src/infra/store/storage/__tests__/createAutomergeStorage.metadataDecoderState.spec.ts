import { change, getHeads, from, type Doc } from '@automerge/automerge';
import { afterEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    createAutomergeStorage,
    flushAutomergeStorageWrites,
} from '../createAutomergeStorage';

type Slot = { readonly label: string };
type RootDocument = Record<string, unknown>;
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

/**
 * An adapter with both opt-ins: its decoder remembers the label it last decoded, like a
 * decode mirror, and its metadata write records the mirror it saw when the hook ran.
 */
function createStatefulMetadataAdapter() {
    const decoder = { remembered: 'live-initial' };
    const seenByHook: string[] = [];
    const storage = createAutomergeStorage<Slot, string>('root', 'slot', {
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
        writeMetadata: {
            captureMode: 'operation',
            capture: () => 'intent',
            reduce: ({ captured }) => captured,
        },
        mutateCrdtWithMetadata: ({ doc, key, value }) => {
            seenByHook.push(decoder.remembered);
            doc[key] = value;
        },
    });
    return { decoder, seenByHook, storage };
}

function configureDocument(initial: RootDocument): { readDocument: () => Doc<RootDocument> } {
    let doc: Doc<RootDocument> = from<RootDocument>(initial);
    const port: TestPort = {
        getDoc: () => doc,
        getDocHeads: () => getHeads(doc),
        getSemanticMessage: () => undefined,
        hasDoc: (docId: string) => docId === 'root',
        mutateDoc: ({ changeFn }) => {
            doc = change(doc, (draft) => changeFn(draft));
        },
    };
    configureAutomergeStoragePort(port);
    return { readDocument: () => doc };
}

describe('createAutomergeStorage authority decode of a metadata write', () => {
    afterEach(() => {
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
    });

    it('leaves the decoder state of an adapter that declares it as the write found it', () => {
        const { readDocument } = configureDocument({ slot: { label: 'stored' } });
        const { seenByHook, storage } = createStatefulMetadataAdapter();

        storage.set({ label: 'edited' });
        flushAutomergeStorageWrites();

        expect(readDocument().slot).toEqual({ label: 'edited' });
        expect(seenByHook).toEqual(['live-initial']);
    });

    it('restores the decoder state when the authority decode throws', () => {
        configureDocument({ slot: { label: 'stored' } });
        const decoder = { remembered: 'live-initial' };
        let throwOnce = true;
        const storage = createAutomergeStorage<Slot, string>('root', 'slot', {
            decoderState: {
                capture: () => decoder.remembered,
                restore: (state: string) => {
                    decoder.remembered = state;
                },
            },
            fromCrdt: () => {
                decoder.remembered = 'decoded';
                if (throwOnce) {
                    throwOnce = false;
                    throw new Error('decode failed');
                }
                return { label: 'decoded' };
            },
            writeMetadata: { captureMode: 'operation', capture: () => 'intent', reduce: ({ captured }) => captured },
            mutateCrdtWithMetadata: ({ doc, key, value }) => {
                doc[key] = value;
            },
        });

        storage.set({ label: 'edited' });
        try {
            flushAutomergeStorageWrites();
        } catch {
            // The failed write is not the subject; the decoder state it leaves is.
        }

        expect(decoder.remembered).toBe('live-initial');
    });
});
