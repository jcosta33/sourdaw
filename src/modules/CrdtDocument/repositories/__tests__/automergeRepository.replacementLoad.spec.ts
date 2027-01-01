import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';

import { TransactionalPersistence } from '../../testing/transactionalPersistence';
import { compactProject } from '../../useCases/compactProject';
import { loadCrdtProject } from '../../useCases/loadCrdtProject';
import { persistCrdtProject } from '../../useCases/persistCrdtProject';
import { runCrdtPersistenceLoad } from '../../useCases/runCrdtPersistenceLoad';
import { automergeRepository } from '../automergeRepository';
import { loadPersistenceSnapshotFromIdb } from '../crdtPersistence/loadPersistenceSnapshotFromIdb';
import { EMPTY_PERSISTENCE_AUTHORITY } from '../crdtPersistence/persistenceAuthorityModel';

import {
    completePersistenceWritesUntilSettled,
    ControlledWorker,
    respondToEncodeIncrementals,
    respondToLoad,
    respondToMerge,
    type LoadBundleRequest,
} from './automergeWorkerTestHarness';

const mocks = vi.hoisted(() => ({
    openDatabase: vi.fn(),
}));

vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: <State>(_key: string, factory: () => State): State => factory(),
}));

vi.mock('../crdtPersistence/helpers', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../crdtPersistence/helpers')>()),
    openDatabase: mocks.openDatabase,
}));

/**
 * The queue state an ordinary editing session sits in: a project loaded, its
 * durable authority adopted, and the root already a base record incrementals
 * can extend. A queue with a replacement still pending writes a full bundle
 * instead.
 *
 * The authority is the empty one because this fixture's store starts empty, so
 * the first save's compare-and-swap claims exactly the revision that is there.
 */
async function loadRootOnlyProject(): Promise<void> {
    await runCrdtPersistenceLoad(() =>
        Promise.resolve({
            loaded: true,
            snapshot: {
                authority: EMPTY_PERSISTENCE_AUTHORITY,
                bundle: new Map([['root', new Uint8Array([1])]]),
            },
        })
    );
}

/**
 * The graph loads once at collection time, not per test: a per-test
 * `vi.resetModules()` forces every `await import` to re-evaluate the whole
 * CrdtDocument graph (automerge WASM init included) inside the test body, so
 * under parallel load the test blows the 5000 ms budget while its real work is
 * microseconds of deterministic microtasks. The worker/persistence harness
 * stays microtask-driven (no real timers anywhere).
 */
describe('AutomergeRepository replacement load authority', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        ControlledWorker.reset();
        vi.stubGlobal('Worker', ControlledWorker);
        mocks.openDatabase.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('aborts an old incremental before a delayed replacement load can adopt authority', async () => {
        const persistence = new TransactionalPersistence();
        mocks.openDatabase.mockImplementation(() => Promise.resolve(persistence.database));

        automergeRepository.reset();
        await loadRootOnlyProject();
        automergeRepository.createProject('project');
        const baseCompaction = compactProject();
        const baseTransaction = await persistence.waitForTransaction('readwrite', 1);
        baseTransaction.complete();
        await baseCompaction;

        let resolveDeferredLoad: ((value: { worker: ControlledWorker; request: LoadBundleRequest }) => void) | null =
            null;
        const deferredLoad = new Promise<{ worker: ControlledWorker; request: LoadBundleRequest }>((resolve) => {
            resolveDeferredLoad = resolve;
        });
        let hasDeferredLoad = false;
        ControlledWorker.onPostMessage = (worker, request) => {
            if (!hasDeferredLoad && request.type === 'loadBundle') {
                hasDeferredLoad = true;
                resolveDeferredLoad?.({ worker, request });
                return;
            }
            queueMicrotask(() => {
                if (request.type === 'loadBundle') {
                    respondToLoad(worker, request);
                } else if (request.type === 'mergeBundle') {
                    respondToMerge(worker, request);
                } else if (request.type === 'encodeIncrementals') {
                    respondToEncodeIncrementals(worker, request);
                }
            });
        };

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.oldGenerationEdit = true;
        });
        const oldSave = persistCrdtProject();
        const oldTransaction = await persistence.waitForTransaction('readwrite', 2);
        expect(oldTransaction.writes.some(({ kind }) => kind === 'add')).toBe(true);

        const replacementLoad = loadCrdtProject();
        await persistence.waitForTransaction('readonly', 1);
        const delayedWorkerRequest = await deferredLoad;
        expect(delayedWorkerRequest.worker.posted.filter(({ type }) => type === 'encodeIncrementals')).toHaveLength(1);
        oldTransaction.complete();
        respondToLoad(delayedWorkerRequest.worker, delayedWorkerRequest.request);

        await expect(oldSave).resolves.toBeUndefined();
        await expect(replacementLoad).resolves.toBe(true);

        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.afterReplacementLoad = true;
        });
        const postLoadSave = persistCrdtProject();
        await completePersistenceWritesUntilSettled({
            operation: postLoadSave,
            persistence,
            startOccurrence: 3,
        });

        expect(delayedWorkerRequest.worker.posted.filter(({ type }) => type === 'encodeIncrementals')).toHaveLength(2);

        const durableBundle = (await loadPersistenceSnapshotFromIdb())?.bundle ?? null;
        if (!durableBundle) {
            throw new Error('Expected durable project bundle');
        }
        automergeRepository.reset();
        await expect(automergeRepository.loadAll({ bundle: durableBundle, shouldCommit: () => true })).resolves.toBe(
            true
        );

        expect(automergeRepository.getDoc<Record<string, unknown>>('root')).toMatchObject({
            afterReplacementLoad: true,
        });
        expect(automergeRepository.getDoc<Record<string, unknown>>('root')).not.toHaveProperty('oldGenerationEdit');
        expect(oldTransaction.isAbortRequested()).toBe(true);
    });
});
