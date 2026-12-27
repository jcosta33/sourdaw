import { load, save } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, describeAppActionRefusal, redo, undo } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { createProjectId } from '../../models/ProjectData';
import references from '../../services/__tests__/fixtures/scalaParity.json';
import { defaultProjectStoreState, projectStore, type ProjectStoreState } from '../../stores/projectStore';
import { getProjectHandlers } from '../getProjectHandlers';
import { importSclFile } from '../importSclFile';
import { runProjectLoadTransaction } from '../projectPersistence/helpers/runProjectLoadTransaction';
import { setProjectIdentityTransitionDependencies } from '../projectPersistence/projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../projectPersistence/saveProject/initProjectDirtyTracking';

type UndoHistoryEntry = NonNullable<typeof undoHistoryStore.value>['past'][number];

function expectActionEntry(entry: UndoHistoryEntry | undefined) {
    if (entry?.kind !== 'action') {
        throw new Error(`Expected action undo entry, received ${entry?.kind ?? 'undefined'}`);
    }
    return entry;
}

const mocks = vi.hoisted(() => ({
    pickFiles: vi.fn<() => Promise<File[] | null>>(),
    notifyUser: vi.fn(),
}));

vi.mock('../fileDialog', () => ({ pickFiles: mocks.pickFiles }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

const reference = references.parsed.find((entry) => entry.id === 'mixed')!;
const secondReference = references.parsed.find((entry) => entry.id === 'ratios-and-integer-period')!;

type StoragePort = NonNullable<Parameters<typeof configureAutomergeStoragePort>[0]>;

function readStoredTuning(): ProjectStoreState['tuning'] | undefined {
    return getCrdtDoc<{ projectMeta: { tuning: ProjectStoreState['tuning'] } }>('root')?.projectMeta.tuning;
}

describe('importSclFile typed action and undo integration', () => {
    let stopDirtyTracking: (() => void) | undefined;
    let bridgeDescriptor: PropertyDescriptor | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        fillActionDispatchRegisteredPorts();
        agentProjectRepairStateStore.set(null);
        bridgeDescriptor = Object.getOwnPropertyDescriptor(window, 'sourdaw');
        Reflect.deleteProperty(window, 'sourdaw');
        configureAutomergeStoragePort(null);
        clearHandlerRegistry();
        registerHandlerMap(getProjectHandlers());
        clearUndoHistory();
        resetCrdtProjectAuthority('Scala action integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        flushAutomergeStorageWrites();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transaction = runProjectLoadTransaction();
        await expect(transaction.prepare()).resolves.toBe(true);
        expect(transaction.activate()).toBe(true);
        stopDirtyTracking = initProjectDirtyTracking();
        expect(projectStore.value?.dirty).toBe(false);
        mocks.pickFiles.mockResolvedValue([new File([reference.content], 'valid.scl')]);
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        stopDirtyTracking?.();
        clearUndoHistory();
        clearHandlerRegistry();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
        if (bridgeDescriptor) {
            Object.defineProperty(window, 'sourdaw', bridgeDescriptor);
        } else {
            Reflect.deleteProperty(window, 'sourdaw');
        }
    });

    it('commits importSclFile through setProjectTuning and round-trips through undo, redo, and session replay contract', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);

        await importSclFile();
        flushAutomergeStorageWrites();

        const importedTuning = structuredClone(projectStore.value!.tuning);
        expect(importedTuning.name).toBe(reference.name);
        expect(importedTuning.frequencies).toHaveLength(128);
        expect(readStoredTuning()).toEqual(importedTuning);
        expect(projectStore.value?.dirty).toBe(true);

        const entries = undoHistoryStore.value?.past ?? [];
        expect(entries).toHaveLength(1);
        const entry = expectActionEntry(entries[0]);
        expect(entry.action.type).toBe('setProjectTuning');
        expect(getProjectHandlers().setProjectTuning.validateSessionEntry?.(entry)).toBe(true);

        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Imported scale "Unnamed" — stored on the project; no instrument consumes project tuning yet',
            'success'
        );

        await undo();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning).toEqual(previousTuning);
        expect(readStoredTuning()).toEqual(previousTuning);

        await redo();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning).toEqual(importedTuning);
        expect(readStoredTuning()).toEqual(importedTuning);
    });

    it('preserves the imported tuning across a real Automerge binary save, wipe, and reopen', async () => {
        await importSclFile();
        flushAutomergeStorageWrites();

        const importedTuning = structuredClone(projectStore.value!.tuning);
        const rootDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        const savedBytes = save(rootDoc);

        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        const reopenedDoc = load<Record<string, unknown>>(savedBytes);
        replaceCrdtDoc({ id: 'root', doc: reopenedDoc });
        registerProjectSlotProjections();
        projectCrdtToStores({ resetProjections: true });

        expect(projectStore.value?.tuning).toEqual(importedTuning);
        expect(projectStore.value?.tuning.frequencies).toHaveLength(128);
        expect(readStoredTuning()).toEqual(importedTuning);
    });

    it('preserves wide-interval Scala frequencies as exact JS numbers across save, reopen, undo, and redo', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);
        mocks.pickFiles.mockResolvedValueOnce([new File(['! custom.scl\nBright twelve\n1\n2/1\n'], 'wide.scl')]);

        await importSclFile();
        flushAutomergeStorageWrites();

        const importedTuning = structuredClone(projectStore.value!.tuning);
        expect(importedTuning.frequencies).toHaveLength(128);
        expect(importedTuning.frequencies[113]).toBe(440 * 2 ** 44);
        expect(typeof importedTuning.frequencies[114]).toBe('number');
        expect(importedTuning.frequencies[114]).toBe(440 * 2 ** 45);
        expect(typeof importedTuning.frequencies[127]).toBe('number');
        expect(importedTuning.frequencies[127]).toBe(440 * 2 ** 58);

        const storedBeforeReopen = readStoredTuning();
        expect(storedBeforeReopen).toEqual(importedTuning);
        for (const frequency of storedBeforeReopen!.frequencies) {
            expect(typeof frequency).toBe('number');
        }
        expect(() => JSON.stringify(storedBeforeReopen)).not.toThrow();

        const rootDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        const savedBytes = save(rootDoc);

        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        const reopenedDoc = load<Record<string, unknown>>(savedBytes);
        replaceCrdtDoc({ id: 'root', doc: reopenedDoc });
        registerProjectSlotProjections();
        projectCrdtToStores({ resetProjections: true });

        expect(projectStore.value?.tuning).toEqual(importedTuning);
        const storedAfterReopen = readStoredTuning();
        expect(storedAfterReopen).toEqual(importedTuning);
        for (const frequency of storedAfterReopen!.frequencies) {
            expect(typeof frequency).toBe('number');
        }
        expect(() => JSON.stringify(storedAfterReopen)).not.toThrow();

        await undo();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning).toEqual(previousTuning);
        expect(readStoredTuning()).toEqual(previousTuning);

        await redo();
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning).toEqual(importedTuning);
        const storedAfterRedo = readStoredTuning();
        expect(storedAfterRedo).toEqual(importedTuning);
        for (const frequency of storedAfterRedo!.frequencies) {
            expect(typeof frequency).toBe('number');
        }
    });

    it('keeps B and records only B undo entry when B finishes before pending A', async () => {
        const firstFile = new File([reference.content], 'first.scl');
        const secondFile = new File([secondReference.content], 'second.scl');
        const firstEntered = Promise.withResolvers<void>();
        const firstGate = Promise.withResolvers<string>();
        vi.spyOn(firstFile, 'text').mockImplementation(() => {
            firstEntered.resolve();
            return firstGate.promise;
        });
        mocks.pickFiles.mockResolvedValueOnce([firstFile]).mockResolvedValueOnce([secondFile]);

        const firstImport = importSclFile();
        await firstEntered.promise;
        await importSclFile();
        firstGate.resolve(reference.content);
        await firstImport;
        flushAutomergeStorageWrites();

        expect(projectStore.value?.tuning.name).toBe(secondReference.name);
        for (const [note, frequency] of projectStore.value!.tuning.frequencies.entries()) {
            expect(Math.abs(frequency - secondReference.frequencies[note]!)).toBeLessThan(1e-9);
        }
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(expectActionEntry(undoHistoryStore.value?.past[0]).action.type).toBe('setProjectTuning');
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Imported scale "Unnamed" — stored on the project; no instrument consumes project tuning yet',
            'success'
        );
    });

    it.each<File[] | null>([null, []])(
        'records no action, undo entry, or notification when picker returns %s',
        async (selection) => {
            const prior = structuredClone(projectStore.value);
            mocks.pickFiles.mockResolvedValueOnce(selection);

            await importSclFile();
            flushAutomergeStorageWrites();

            expect(projectStore.value).toEqual(prior);
            expect(readStoredTuning()).toEqual(prior?.tuning);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        }
    );

    it('reports malformed physical line without mutating tuning or recording undo', async () => {
        const prior = structuredClone(projectStore.value);
        mocks.pickFiles.mockResolvedValueOnce([
            new File(['! demo.scl\nDemo\n! count comment\n1\n3/0\n'], 'invalid.scl'),
        ]);

        await importSclFile();
        flushAutomergeStorageWrites();

        expect(projectStore.value).toEqual(prior);
        expect(readStoredTuning()).toEqual(prior?.tuning);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Failed to import Scala file at line 5: Zero denominator in ratio',
            'error'
        );
    });

    it('preserves ordinary project edits made while read is pending', async () => {
        const file = new File([reference.content], 'valid.scl');
        const readEntered = Promise.withResolvers<void>();
        const readGate = Promise.withResolvers<string>();
        vi.spyOn(file, 'text').mockImplementation(() => {
            readEntered.resolve();
            return readGate.promise;
        });
        mocks.pickFiles.mockResolvedValueOnce([file]);

        const importing = importSclFile();
        await readEntered.promise;
        projectStore.set({ ...projectStore.value!, name: 'Renamed During Import', updatedAt: 999 });
        flushAutomergeStorageWrites();

        readGate.resolve(reference.content);
        await importing;
        flushAutomergeStorageWrites();

        expect(projectStore.value?.name).toBe('Renamed During Import');
        expect(projectStore.value?.updatedAt).toBe(999);
        expect(projectStore.value?.tuning.name).toBe(reference.name);
        expect(readStoredTuning()).toEqual(projectStore.value?.tuning);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('treats re-importing the identical tuning as a no-write with no undo entry, dirty mark, or success notice', async () => {
        await importSclFile();
        flushAutomergeStorageWrites();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        projectStore.set({ ...projectStore.value!, dirty: false });
        mocks.notifyUser.mockClear();

        mocks.pickFiles.mockResolvedValueOnce([new File([reference.content], 'valid.scl')]);
        await importSclFile();
        flushAutomergeStorageWrites();

        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(projectStore.value?.dirty).toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('warns via describeAppActionRefusal when admission refuses setProjectTuning', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'rev-repair',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [{ kind: 'repair-project-invariants', targetIds: [] }],
            status: 'repair-required',
        });
        let expectedRefusal = '';
        try {
            expectedRefusal = describeAppActionRefusal('setProjectTuning');
            await importSclFile();
        } finally {
            agentProjectRepairStateStore.set(null);
        }

        expect(projectStore.value?.tuning).toEqual(previousTuning);
        expect(readStoredTuning()).toEqual(previousTuning);
        expect(projectStore.value?.dirty).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(expectedRefusal, 'warning');
    });

    it.each(['prepared', 'same-id'] as const)(
        'ignores a stale pending import after a %s replacement',
        async (replacement) => {
            const selection = Promise.withResolvers<File[] | null>();
            mocks.pickFiles.mockReturnValueOnce(selection.promise);
            const importing = importSclFile();
            const transaction = runProjectLoadTransaction();
            await expect(transaction.prepare()).resolves.toBe(true);
            let activated = true;
            if (replacement === 'same-id') {
                const previousId = projectStore.value?.projectId;
                resetCrdtProjectAuthority('Successor project');
                removeCrdtDoc('root');
                createCrdtDoc('root');
                projectStore.set({
                    ...structuredClone(defaultProjectStoreState),
                    projectId: previousId ?? createProjectId(),
                    name: 'Successor project',
                    loading: false,
                    initialized: true,
                });
                activated = transaction.activate();
                flushAutomergeStorageWrites();
            }
            expect(activated).toBe(true);
            const prior = structuredClone(projectStore.value);

            selection.resolve([new File([reference.content], 'outgoing.scl')]);
            await importing;
            flushAutomergeStorageWrites();

            expect(projectStore.value).toEqual(prior);
            expect(readStoredTuning()).toEqual(prior?.tuning);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        }
    );

    it.each(['rejected', 'invalid'] as const)(
        'silences a stale %s pending read after a same-id project replacement',
        async (outcome) => {
            const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
            const file = new File(['! demo.scl\nDemo\n1\n3/0\n'], 'outgoing.scl');
            const readEntered = Promise.withResolvers<void>();
            const readGate = Promise.withResolvers<string>();
            vi.spyOn(file, 'text').mockImplementation(() => {
                readEntered.resolve();
                return readGate.promise;
            });
            mocks.pickFiles.mockResolvedValueOnce([file]);

            const importing = importSclFile();
            await readEntered.promise;

            const previousId = projectStore.value?.projectId;
            const transaction = runProjectLoadTransaction();
            await expect(transaction.prepare()).resolves.toBe(true);
            resetCrdtProjectAuthority('Successor project');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: previousId ?? createProjectId(),
                name: 'Successor project',
                loading: false,
                initialized: true,
            });
            expect(transaction.activate()).toBe(true);
            flushAutomergeStorageWrites();
            const prior = structuredClone(projectStore.value);

            if (outcome === 'rejected') {
                readGate.reject(new Error('stale read failed'));
            } else {
                readGate.resolve('! demo.scl\nDemo\n! count comment\n1\n3/0\n');
            }
            await importing;
            flushAutomergeStorageWrites();

            expect(projectStore.value).toEqual(prior);
            expect(readStoredTuning()).toEqual(prior?.tuning);
            expect(projectStore.value?.dirty).toBe(false);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
            expect(consoleError).not.toHaveBeenCalled();
        }
    );

    it('rolls back tuning, leaves dirty false, and records no undo entry when storage refuses the commit', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        const baseDoc = getCrdtDoc<Record<string, unknown>>('root')!;
        const refusal = new Error('storage write refused');
        const refusingPort: StoragePort = {
            hasDoc: () => true,
            getDoc: () => baseDoc,
            mutateDoc: () => {
                throw refusal;
            },
        };
        configureAutomergeStoragePort(refusingPort);

        await importSclFile();

        expect(projectStore.value?.tuning).toEqual(previousTuning);
        expect(readStoredTuning()).toEqual(previousTuning);
        expect(projectStore.value?.dirty).toBe(false);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith('Failed to import Scala file', 'error');
        expect(consoleError).toHaveBeenCalledWith('Scala import error:', refusal);
    });

    it('rolls back tuning and records no undo entry when a synchronous tuning subscriber prepares a replacement', async () => {
        const previousTuning = structuredClone(projectStore.value!.tuning);
        const transaction = runProjectLoadTransaction();
        let preparation: Promise<boolean> | undefined;
        const unsubscribe = projectStore.subscribe((project) => {
            if (!preparation && project?.tuning.name === reference.name && !project.dirty) {
                preparation = transaction.prepare();
            }
        });
        try {
            await importSclFile();
            flushAutomergeStorageWrites();

            expect(preparation).toBeDefined();
            await expect(preparation).resolves.toBe(true);
            expect(projectStore.value?.tuning).toEqual(previousTuning);
            expect(readStoredTuning()).toEqual(previousTuning);
            expect(projectStore.value?.dirty).toBe(false);
            expect(undoHistoryStore.value?.past).toHaveLength(0);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });

    it('commits tuning and dirty while suppressing success when a synchronous dirty subscriber starts a newer import', async () => {
        let newerImport: Promise<void> | undefined;
        const unsubscribe = projectStore.subscribe((project) => {
            if (!newerImport && project?.dirty) {
                mocks.pickFiles.mockResolvedValueOnce(null);
                newerImport = importSclFile();
            }
        });
        try {
            await importSclFile();
            expect(newerImport).toBeDefined();
            await newerImport;
            flushAutomergeStorageWrites();

            expect(projectStore.value?.dirty).toBe(true);
            expect(projectStore.value?.tuning.name).toBe(reference.name);
            expect(readStoredTuning()).toEqual(projectStore.value?.tuning);
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        } finally {
            unsubscribe();
        }
    });
});
