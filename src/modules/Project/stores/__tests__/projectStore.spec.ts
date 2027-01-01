import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    configureAutomergeStoragePort,
    findAutomergeStorageRawProjectionLosses,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';

import { isCanonicalProjectId } from '../../models/ProjectData';
import {
    defaultProjectStoreState,
    getSettledProjectId,
    getSettledProjectIdentity,
    projectStore,
    readSettledProjectId,
    readSettledProjectIdentity,
    type ProjectStoreState,
} from '../projectStore';

type TestDoc = {
    [key: string]: unknown;
};

type TestPort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

type DurableProjectMeta = Pick<
    ProjectStoreState,
    | 'projectId'
    | 'name'
    | 'createdAt'
    | 'updatedAt'
    | 'keyRoot'
    | 'scaleName'
    | 'tuning'
    | 'panLawDb'
    | 'productionBrief'
>;

const fake_doc: TestDoc = {};
let mutation_count = 0;

function clear_fake_doc(): void {
    for (const key of Object.keys(fake_doc)) {
        delete fake_doc[key];
    }
}

function configure_fake_crdt_port(): void {
    const port: TestPort = {
        getDoc: () => fake_doc,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            mutation_count += 1;
            changeFn(fake_doc);
        },
    };

    configureAutomergeStoragePort(port);
}

async function flush_pending_frame(): Promise<void> {
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            resolve();
        });
    });
}

function create_default_state(): ProjectStoreState {
    return structuredClone(defaultProjectStoreState);
}

function create_valid_tuning(): ProjectStoreState['tuning'] {
    return {
        name: 'Valid Tuning',
        frequencies: Array.from({ length: 128 }, (_, index) => 220 * 2 ** (index / 12)),
    };
}

function create_valid_meta(): DurableProjectMeta {
    return {
        projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        name: 'Loaded Project',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        keyRoot: 7,
        scaleName: 'dorian',
        tuning: create_valid_tuning(),
        panLawDb: -3,
        productionBrief: structuredClone(defaultProjectStoreState.productionBrief),
    };
}

async function reset_store_and_doc(): Promise<void> {
    configureAutomergeStoragePort(null);
    projectStore.set(create_default_state());
    await flush_pending_frame();
    clear_fake_doc();
    mutation_count = 0;
    configure_fake_crdt_port();
}

describe('projectStore', () => {
    beforeEach(async () => {
        await reset_store_and_doc();
    });

    afterEach(() => {
        configureAutomergeStoragePort(null);
    });

    it('does not commit an aborted pending metadata owner when dirty is cleared', async () => {
        const initial = {
            ...create_valid_meta(),
            dirty: true,
            loading: false,
            initialized: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
        };
        projectStore.set(initial);
        await flush_pending_frame();
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            projectStore.set({ ...initial, name: 'Pending name' });
        });
        const pending = projectStore.value!;
        expect(pending.name).toBe('Pending name');
        projectStore.set({ ...pending, dirty: false });
        transaction.abort();
        await flush_pending_frame();
        expect(fake_doc.projectMeta).toMatchObject({ name: initial.name });
        expect(projectStore.value?.name).toBe(initial.name);
    });

    it('persists a durable metadata edit combined with clearing dirty', async () => {
        const initial = {
            ...create_valid_meta(),
            dirty: true,
            loading: false,
            initialized: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
        };
        projectStore.set(initial);
        await flush_pending_frame();
        projectStore.set({ ...initial, name: 'Saved name', dirty: false });
        await flush_pending_frame();
        expect(fake_doc.projectMeta).toMatchObject({ name: 'Saved name' });
    });

    it('should sanitize malformed persisted project metadata to safe defaults without throwing', () => {
        fake_doc.projectMeta = 'malformed-project-meta';

        expect(() => projectStore.hydrate()).not.toThrow();

        expect(projectStore.value).toEqual({
            ...defaultProjectStoreState,
            projectId: undefined,
        });
    });

    it('should hydrate valid durable metadata with cold-start transient defaults', () => {
        fake_doc.projectMeta = create_valid_meta();

        projectStore.hydrate();

        expect(projectStore.value).toEqual({
            ...create_valid_meta(),
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        });
    });

    it.each(['unknown-scale', 'constructor'])(
        'defaults an invalid persisted scale name %j during hydration',
        (scaleName) => {
            fake_doc.projectMeta = { ...create_valid_meta(), scaleName };

            projectStore.hydrate();

            expect(projectStore.value?.scaleName).toBe(defaultProjectStoreState.scaleName);
        }
    );

    it('keeps a legacy projection without identity visibly noncanonical', () => {
        const { projectId: _projectId, ...legacyMeta } = create_valid_meta();
        fake_doc.projectMeta = legacyMeta;

        projectStore.hydrate();

        expect(projectStore.value).toEqual({
            ...legacyMeta,
            projectId: undefined,
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        });
    });

    it.each(['not-a-uuid', '123e4567-e89b-42d3-7456-426614174000'])(
        'keeps malformed persisted identity %s visibly noncanonical until migration',
        (projectId) => {
            const persistedMeta = { ...create_valid_meta(), projectId };
            fake_doc.projectMeta = persistedMeta;

            projectStore.hydrate();

            expect(projectStore.value).toEqual({
                ...persistedMeta,
                projectId,
                dirty: false,
                loading: true,
                identityMigrationPending: false,
                identityPersistencePending: false,
                initialized: false,
            });
            expect(isCanonicalProjectId(projectStore.value?.projectId)).toBe(false);
            expect(findAutomergeStorageRawProjectionLosses({ docId: 'root', document: fake_doc })).toEqual([]);
        }
    );

    it('publishes only a canonical project identity whose migration has settled', () => {
        const settledProjectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        projectStore.set({
            ...create_default_state(),
            projectId: settledProjectId,
            identityMigrationPending: false,
            initialized: true,
        });
        expect(getSettledProjectId()).toBe(settledProjectId);
        expect(getSettledProjectIdentity()).toEqual({ projectId: settledProjectId });

        projectStore.set({
            ...create_default_state(),
            projectId: settledProjectId,
            identityMigrationPending: false,
            initialized: false,
        });
        expect(getSettledProjectId()).toBeUndefined();
        expect(getSettledProjectIdentity()).toBeUndefined();

        projectStore.set({ ...create_default_state(), projectId: 'not-a-uuid', identityMigrationPending: false });
        expect(getSettledProjectId()).toBeUndefined();

        projectStore.set({ ...create_default_state(), projectId: settledProjectId, identityMigrationPending: true });
        expect(getSettledProjectId()).toBeUndefined();

        projectStore.set({ ...create_default_state(), projectId: undefined, identityMigrationPending: false });
        expect(getSettledProjectId()).toBeUndefined();

        expect(
            readSettledProjectId({ projectId: settledProjectId, identityMigrationPending: false, initialized: true })
        ).toBe(settledProjectId);
        expect(
            readSettledProjectIdentity({
                projectId: settledProjectId,
                identityMigrationPending: false,
                initialized: true,
            })
        ).toEqual({ projectId: settledProjectId });
        expect(
            readSettledProjectId({ projectId: settledProjectId, identityMigrationPending: false, initialized: false })
        ).toBeUndefined();
        expect(readSettledProjectId({ projectId: 'not-a-uuid', identityMigrationPending: false })).toBeUndefined();
        expect(readSettledProjectId({ projectId: settledProjectId, identityMigrationPending: true })).toBeUndefined();
        expect(
            readSettledProjectId({ projectId: settledProjectId, identityMigrationPending: 'unknown' })
        ).toBeUndefined();
    });

    it('should ignore legacy persisted transient flags on cold-start hydration', () => {
        fake_doc.projectMeta = {
            ...create_valid_meta(),
            dirty: true,
            loading: false,
            initialized: true,
        };

        projectStore.hydrate();

        expect(projectStore.value).toEqual({
            ...create_valid_meta(),
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        });
    });

    it('should preserve current transient flags when CRDT projection hydrates durable metadata', async () => {
        projectStore.set({
            ...create_default_state(),
            dirty: true,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: true,
        });
        await flush_pending_frame();
        clear_fake_doc();
        mutation_count = 0;
        const changed_meta = { ...create_valid_meta(), updatedAt: 1_700_000_002_000 };
        fake_doc.projectMeta = changed_meta;

        projectStore.hydrate();

        expect(projectStore.value).toEqual({
            ...changed_meta,
            dirty: true,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: true,
        });
    });

    it('should default malformed durable fields independently while preserving valid neighboring durable fields', () => {
        const valid_meta = create_valid_meta();
        fake_doc.projectMeta = {
            projectId: valid_meta.projectId,
            name: valid_meta.name,
            createdAt: 'bad-date',
            updatedAt: valid_meta.updatedAt,
            keyRoot: 99,
            scaleName: valid_meta.scaleName,
            tuning: valid_meta.tuning,
            productionBrief: valid_meta.productionBrief,
        };

        projectStore.hydrate();

        expect(projectStore.value).toEqual({
            projectId: valid_meta.projectId,
            name: valid_meta.name,
            createdAt: defaultProjectStoreState.createdAt,
            updatedAt: valid_meta.updatedAt,
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            keyRoot: defaultProjectStoreState.keyRoot,
            scaleName: valid_meta.scaleName,
            tuning: valid_meta.tuning,
            panLawDb: defaultProjectStoreState.panLawDb,
            productionBrief: valid_meta.productionBrief,
            initialized: false,
        });
    });

    it('should default malformed tuning without dropping valid neighboring project metadata', async () => {
        const valid_meta = create_valid_meta();
        const invalid_tunings = [
            {
                label: 'bad name',
                tuning: { name: 12, frequencies: valid_meta.tuning.frequencies },
            },
            {
                label: 'bad frequencies',
                tuning: { name: 'Bad Frequencies', frequencies: 'not-frequencies' },
            },
            {
                label: 'non-128 frequencies',
                tuning: { name: 'Short Frequencies', frequencies: Array.from({ length: 127 }, () => 440) },
            },
            {
                label: 'non-finite frequencies',
                tuning: {
                    name: 'Non-finite Frequencies',
                    frequencies: Array.from({ length: 128 }, (_, index) => (index === 64 ? Number.NaN : 440)),
                },
            },
        ];

        for (const invalid_tuning of invalid_tunings) {
            await reset_store_and_doc();
            fake_doc.projectMeta = {
                ...valid_meta,
                tuning: invalid_tuning.tuning,
            };

            projectStore.hydrate();

            expect(projectStore.value, invalid_tuning.label).toEqual({
                ...valid_meta,
                dirty: false,
                loading: true,
                identityMigrationPending: false,
                identityPersistencePending: false,
                tuning: defaultProjectStoreState.tuning,
                initialized: false,
            });
        }
    });

    it('should not write back when clean CRDT metadata hydrates exactly', async () => {
        fake_doc.projectMeta = create_valid_meta();

        projectStore.hydrate();
        await flush_pending_frame();

        expect(projectStore.value).toEqual({
            ...create_valid_meta(),
            dirty: false,
            loading: true,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: false,
        });
        expect(mutation_count).toBe(0);
    });

    it('keeps an already-clean production brief by reference through projectMeta hydrate', () => {
        // Hydrate JSON-roundtrips the slot, so nested brief identity with the pre-hydrate
        // object cannot hold. A Symbol marker on the pending state survives only when
        // sanitize returns that same object — setProjected rebuilds strip symbols.
        const accept_marker = Symbol('projectMeta-sanitize-accept');
        const clean = create_default_state();
        Object.defineProperty(clean, accept_marker, { value: true, enumerable: true });
        fake_doc.projectMeta = {
            projectId: clean.projectId,
            name: clean.name,
            createdAt: clean.createdAt,
            updatedAt: clean.updatedAt,
            keyRoot: clean.keyRoot,
            scaleName: clean.scaleName,
            tuning: clean.tuning,
            panLawDb: clean.panLawDb,
            productionBrief: clean.productionBrief,
        };

        projectStore.set(clean);
        expect(Object.is(projectStore.value?.productionBrief, clean.productionBrief)).toBe(true);
        projectStore.hydrate();

        // Marker survives only when sanitize accepts the rebased pending by reference.
        expect(Object.getOwnPropertyDescriptor(projectStore.value, accept_marker)?.value).toBe(true);
    });

    it('preserves a pending projectMeta write across hydrate of an unchanged document snapshot', () => {
        const accept_marker = Symbol('projectMeta-pending-accept');
        const meta = create_valid_meta();
        fake_doc.projectMeta = meta;

        const authored: ProjectStoreState = {
            ...create_default_state(),
            ...meta,
            dirty: true,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: true,
        };
        Object.defineProperty(authored, accept_marker, { value: true, enumerable: true });
        projectStore.set(authored);

        // Same durable snapshot as the pending write's base; do not flush the rAF commit.
        projectStore.hydrate();

        expect(projectStore.value?.dirty).toBe(true);
        expect(projectStore.value?.initialized).toBe(true);
        expect(Object.getOwnPropertyDescriptor(projectStore.value, accept_marker)?.value).toBe(true);
    });

    it('writes production brief revisions through the collaborative project document', async () => {
        const state = create_default_state();
        const productionBrief = {
            ...state.productionBrief,
            revision: 1,
            vision: 'Intimate verses',
            updatedAt: state.updatedAt + 1,
        };

        projectStore.set({ ...state, productionBrief });
        await flush_pending_frame();

        expect(fake_doc.projectMeta).toEqual(expect.objectContaining({ productionBrief }));
        expect(fake_doc.projectMeta).toEqual(expect.objectContaining({ projectId: state.projectId }));
        expect(mutation_count).toBe(1);
    });

    it('hydrates legacy projectMeta without panLawDb to -3 dB and preserves valid pan laws', async () => {
        const { panLawDb: _omitted, ...legacyMeta } = create_valid_meta();
        fake_doc.projectMeta = legacyMeta;

        projectStore.hydrate();
        expect(projectStore.value?.panLawDb).toBe(-3);

        for (const panLawDb of [0, -3, -4.5, -6] as const) {
            await reset_store_and_doc();
            fake_doc.projectMeta = { ...create_valid_meta(), panLawDb };
            projectStore.hydrate();
            expect(projectStore.value?.panLawDb).toBe(panLawDb);

            const next = { ...create_default_state(), panLawDb };
            projectStore.set(next);
            await flush_pending_frame();
            expect(fake_doc.projectMeta).toEqual(expect.objectContaining({ panLawDb }));
        }
    });

    it.each([-2, -9, '6', null, Number.NaN])(
        'defaults malformed panLawDb %j to -3 dB without dropping neighboring metadata',
        (badPanLaw) => {
            const valid_meta = create_valid_meta();
            fake_doc.projectMeta = { ...valid_meta, panLawDb: badPanLaw };

            projectStore.hydrate();

            expect(projectStore.value).toEqual({
                ...valid_meta,
                panLawDb: defaultProjectStoreState.panLawDb,
                dirty: false,
                loading: true,
                identityMigrationPending: false,
                identityPersistencePending: false,
                initialized: false,
            });
        }
    );
});
