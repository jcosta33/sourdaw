import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';

import {
    MIDI_LEARN_MAPPINGS_SCHEMA_VERSION,
    midiLearnStore,
    type MidiLearnState,
    type MidiMapping,
} from '../midiLearnStore';

type RootDocument = Record<string, unknown>;
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function mapping(id: string, cc: number): MidiMapping {
    return {
        id,
        channel: 0,
        cc,
        targetType: 'trackGain',
        trackId: 'track-1',
        minValue: 0,
        maxValue: 1,
    };
}

function midiLearnSlot(state: MidiLearnState): Record<string, unknown> {
    return {
        mappingsSchemaVersion: state.mappingsSchemaVersion,
        mappings: structuredClone(state.mappings),
    };
}

function createDocumentPort(initial: RootDocument) {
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
    return {
        port,
        document: () => doc,
        /** A collaborator's change arriving in the shared document, merged like sync does. */
        applyPeerChange: (changeFn: (draft: RootDocument) => void): void => {
            const peer = change(clone(doc), (draft) => changeFn(draft));
            doc = merge(clone(doc), peer);
        },
        readMappings: (): MidiMapping[] => structuredClone((doc.midiLearn as { mappings: MidiMapping[] }).mappings),
    };
}

function readMidiLearn(): MidiLearnState {
    const state = midiLearnStore.value;
    if (!state) {
        throw new Error('Expected the MIDI learn store to hold a value');
    }
    return state;
}

beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    configureAutomergeStoragePort(null);
});

afterEach(() => {
    vi.unstubAllGlobals();
    flushAutomergeStorageWrites();
    resetAutomergeStorageProjections('root');
    configureAutomergeStoragePort(null);
});

describe('midiLearnStore pending rebase over a peer change', () => {
    it('keeps a locally added mapping while a peer edits a different mapping', () => {
        const document = createDocumentPort({
            midiLearn: midiLearnSlot({
                mappingsSchemaVersion: MIDI_LEARN_MAPPINGS_SCHEMA_VERSION,
                mappings: [mapping('m1', 1), mapping('m2', 2)],
                isLearning: false,
                learningTarget: null,
            }),
        });
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        midiLearnStore.hydrate();
        expect(readMidiLearn().mappings.map((entry) => entry.id)).toEqual(['m1', 'm2']);

        const current = readMidiLearn();
        midiLearnStore.set({ ...current, mappings: [...current.mappings, mapping('local', 3)] });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        document.applyPeerChange((draft) => {
            const slot = draft.midiLearn as { mappings: MidiMapping[] };
            const second = slot.mappings[1];
            if (!second) {
                throw new Error('Expected the second mapping');
            }
            second.cc = 22;
        });
        midiLearnStore.hydrate({ keepLocalRuntimeState: true });

        const ids = readMidiLearn().mappings.map((entry) => entry.id);
        expect(ids).toHaveLength(3);
        expect(ids).toContain('local');
        expect(readMidiLearn().mappings.find((entry) => entry.id === 'm2')?.cc).toBe(22);

        flushAutomergeStorageWrites();
        expect(document.readMappings().map((entry) => entry.id)).toHaveLength(3);
        expect(document.readMappings().some((entry) => entry.id === 'local')).toBe(true);
    });
});
