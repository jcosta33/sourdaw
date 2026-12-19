import { change, clone, from, getHeads, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
    resetAutomergeStorageProjections,
} from '#/infra/store/storage/createAutomergeStorage';

import { createDefaultProductionBrief, type ProductionBriefStatement } from '../../models/ProductionBrief';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../projectStore';

type RootDocument = Record<string, unknown> & { projectMeta?: unknown };
type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function statement(id: string): ProductionBriefStatement {
    return {
        id,
        scope: { kind: 'project' },
        statement: `Brief constraint ${id}`,
        createdAt: 100,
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
        applyPeerChange: (changeFn: (draft: RootDocument) => void): void => {
            const peer = change(clone(doc), (draft) => changeFn(draft));
            doc = merge(clone(doc), peer);
        },
        readConstraints: (): ProductionBriefStatement[] => {
            const slot = doc.projectMeta as { productionBrief: { hardConstraints: ProductionBriefStatement[] } };
            return structuredClone(slot.productionBrief.hardConstraints);
        },
    };
}

function readProject(): ProjectStoreState {
    const state = projectStore.value;
    if (!state) {
        throw new Error('Expected the project store to hold a value');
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

describe('projectStore pending rebase over a peer change', () => {
    it('keeps a pending production-brief statement when a peer adds another statement', () => {
        const document = createDocumentPort({});
        configureAutomergeStoragePort(document.port);
        resetAutomergeStorageProjections('root');
        projectStore.hydrate();
        projectStore.set({
            ...defaultProjectStoreState,
            createdAt: 100,
            updatedAt: 100,
            loading: false,
            initialized: true,
            productionBrief: createDefaultProductionBrief(100),
        });
        flushAutomergeStorageWrites();
        expect(countPendingAutomergeStorageWrites()).toBe(0);

        const state = readProject();
        projectStore.set({
            ...state,
            productionBrief: {
                ...state.productionBrief,
                hardConstraints: [...state.productionBrief.hardConstraints, statement('local')],
            },
        });
        expect(countPendingAutomergeStorageWrites()).toBe(1);

        document.applyPeerChange((draft) => {
            const slot = draft.projectMeta as {
                productionBrief: { hardConstraints: ProductionBriefStatement[] };
            };
            slot.productionBrief.hardConstraints.push(statement('peer'));
        });
        projectStore.hydrate({ keepLocalRuntimeState: true });

        const ids = readProject().productionBrief.hardConstraints.map((entry) => entry.id);
        expect(ids).toHaveLength(2);
        expect(ids).toContain('local');
        expect(ids).toContain('peer');

        flushAutomergeStorageWrites();
        expect(
            document
                .readConstraints()
                .map((entry) => entry.id)
                .sort()
        ).toEqual(['local', 'peer']);
    });
});
