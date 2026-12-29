import { type BrowserContext, type Page } from '@playwright/test';

import { expect, test } from './e2eTest';

import type { ConfirmPayload, NotifyPayload, PromptPayload } from '../../src/utils/Notification/notificationEventBus';

const CRDT_MODULE_DOCUMENT = '/src/modules/CrdtDocument/models/CrdtRootLineage.ts';
const CRDT_DATABASE_NAME = 'sourdaw-crdt-docs';
const TRANSACTION_GATE_KEY = '__sourdawCrdtTransactionGate';
const PENDING_COMPACTION_KEY = '__sourdawPendingCompaction';

async function openRealm(context: BrowserContext): Promise<Page> {
    const page = await context.newPage();
    await page.goto(CRDT_MODULE_DOCUMENT);
    await page.evaluate(async () => {
        const [{ createEventBus }, { setNotificationEventBus }, { registerCommandPorts }] = await Promise.all([
            import('/src/infra/events/createEventBus.ts'),
            import('/src/utils/Notification/notificationEventBus.ts'),
            import('/src/app/registerCommandPorts.ts'),
        ]);
        type NotificationEvents = {
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        };
        const eventBus = createEventBus<NotificationEvents>();
        const notifications: NotificationEvents['ui.notify'][] = [];
        eventBus.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(eventBus);
        Reflect.set(globalThis, '__sourdawNotifications', notifications);
        registerCommandPorts();
    });
    return page;
}

async function readNotifications(page: Page): Promise<ReadonlyArray<{ message: string; level: string }>> {
    return page.evaluate(() => {
        const notifications: unknown = Reflect.get(globalThis, '__sourdawNotifications');
        if (!Array.isArray(notifications)) {
            throw new TypeError('Expected the captured notifications to be an array');
        }
        return notifications.map((notification) => {
            if (
                typeof notification !== 'object' ||
                notification === null ||
                !('message' in notification) ||
                typeof notification.message !== 'string' ||
                !('level' in notification) ||
                typeof notification.level !== 'string'
            ) {
                throw new TypeError('Expected a captured notification with a message and level');
            }
            return { message: notification.message, level: notification.level };
        });
    });
}

async function clearCrdtDatabase(page: Page): Promise<void> {
    await page.evaluate(async (databaseName) => {
        localStorage.clear();
        await new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(databaseName);
            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error ?? new Error('IndexedDB delete failed'));
            request.onblocked = () => reject(new Error('IndexedDB delete was blocked'));
        });
    }, CRDT_DATABASE_NAME);
}

async function resetAndCompact(page: Page, marker: string): Promise<void> {
    await page.evaluate(async (value) => {
        const [{ automergeRepository }, { compactProject }, { resetCrdtProjectAuthority }] = await Promise.all([
            import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
            import('/src/modules/CrdtDocument/useCases/compactProject.ts'),
            import('/src/modules/CrdtDocument/useCases/resetCrdtProjectAuthority.ts'),
        ]);
        resetCrdtProjectAuthority('native IndexedDB test');
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.marker = value;
        });
        await compactProject();
    }, marker);
}

async function loadProject(page: Page): Promise<boolean> {
    return page.evaluate(async () => {
        const { loadCrdtProject } = await import('/src/modules/CrdtDocument/useCases/loadCrdtProject.ts');
        return loadCrdtProject();
    });
}

async function mutateAndCompact(page: Page, key: string, value: unknown): Promise<void> {
    await page.evaluate(
        async ({ property, nextValue }) => {
            const [{ automergeRepository }, { compactProject }] = await Promise.all([
                import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
                import('/src/modules/CrdtDocument/useCases/compactProject.ts'),
            ]);
            automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
                doc[property] = nextValue;
            });
            await compactProject();
        },
        { property: key, nextValue: value }
    );
}

async function readRoot(page: Page): Promise<Record<string, unknown> | null> {
    return page.evaluate(async () => {
        const { automergeRepository } = await import('/src/modules/CrdtDocument/repositories/automergeRepository.ts');
        const root = automergeRepository.getDoc('root');
        if (!root) {
            return null;
        }
        return structuredClone(root);
    });
}

async function transitionLineage(page: Page, from: string, to: string, marker: string): Promise<void> {
    await page.evaluate(
        async ({ source, target, value }) => {
            const [{ automergeRepository }, { compactProject }, { runCrdtPersistenceOperation }] = await Promise.all([
                import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
                import('/src/modules/CrdtDocument/useCases/compactProject.ts'),
                import('/src/modules/CrdtDocument/useCases/runCrdtPersistenceOperation.ts'),
            ]);
            await runCrdtPersistenceOperation({ type: 'root-lineage-transition', from: source, to: target });
            automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
                doc.lineageMarker = value;
            });
            await compactProject();
        },
        { source: from, target: to, value: marker }
    );
}

async function compactOutcome(page: Page): Promise<{ name: string; message: string }> {
    return page.evaluate(async () => {
        const { compactProject } = await import('/src/modules/CrdtDocument/useCases/compactProject.ts');
        try {
            await compactProject();
            return { name: 'none', message: '' };
        } catch (error) {
            return {
                name: error instanceof Error ? error.name : typeof error,
                message: error instanceof Error ? error.message : String(error),
            };
        }
    });
}

async function installReadwriteTransactionGate(page: Page): Promise<void> {
    await page.evaluate(
        ({ gateKey }) => {
            const originalTransaction = IDBDatabase.prototype.transaction;
            const originalPut = IDBObjectStore.prototype.put;
            let targetTransaction: IDBTransaction | null = null;
            let keepAlive = true;
            let resolveWriteQueued!: () => void;
            const writeQueued = new Promise<void>((resolve) => {
                resolveWriteQueued = resolve;
            });

            function restore(): void {
                keepAlive = false;
                IDBDatabase.prototype.transaction = originalTransaction;
                IDBObjectStore.prototype.put = originalPut;
            }

            IDBDatabase.prototype.transaction = function transaction(storeNames, mode, options): IDBTransaction {
                const transaction = originalTransaction.call(this, storeNames, mode, options);
                if (targetTransaction || mode !== 'readwrite') {
                    return transaction;
                }

                targetTransaction = transaction;
                const store = transaction.objectStore('documents');
                const keepTransactionAlive = (): void => {
                    if (!keepAlive) {
                        return;
                    }
                    const request = store.get('__playwright_keepalive__');
                    request.onsuccess = keepTransactionAlive;
                    request.onerror = () => undefined;
                };
                keepTransactionAlive();
                transaction.addEventListener('abort', restore, { once: true });
                transaction.addEventListener('complete', restore, { once: true });
                return transaction;
            };

            IDBObjectStore.prototype.put = function put(value, key): IDBRequest<IDBValidKey> {
                const request = originalPut.call(this, value, key);
                if (targetTransaction && this.transaction === targetTransaction) {
                    resolveWriteQueued();
                }
                return request;
            };

            Reflect.set(globalThis, gateKey, { writeQueued, restore });
        },
        { gateKey: TRANSACTION_GATE_KEY }
    );
}

async function beginBlockedCompaction(page: Page): Promise<void> {
    await page.evaluate(
        async ({ gateKey, pendingKey }) => {
            const [{ automergeRepository }, { compactProject }] = await Promise.all([
                import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
                import('/src/modules/CrdtDocument/useCases/compactProject.ts'),
            ]);
            const gate = Reflect.get(globalThis, gateKey) as { writeQueued: Promise<void> };
            automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
                doc.abortedGeneration = true;
            });
            const pending = compactProject().then(
                () => ({ status: 'resolved' }),
                (error: unknown) => ({
                    status: 'rejected',
                    message: error instanceof Error ? error.message : String(error),
                })
            );
            Reflect.set(globalThis, pendingKey, pending);
            await gate.writeQueued;
        },
        { gateKey: TRANSACTION_GATE_KEY, pendingKey: PENDING_COMPACTION_KEY }
    );
}

async function abortGenerationAndCommitReplacement(page: Page): Promise<{ status: string; message?: string }> {
    return page.evaluate(async (pendingKey) => {
        const [{ automergeRepository }, { compactProject }, { resetCrdtProjectAuthority }] = await Promise.all([
            import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
            import('/src/modules/CrdtDocument/useCases/compactProject.ts'),
            import('/src/modules/CrdtDocument/useCases/resetCrdtProjectAuthority.ts'),
        ]);
        resetCrdtProjectAuthority('replacement generation');
        automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
            doc.replacementGeneration = true;
        });
        await compactProject();
        const pending = Reflect.get(globalThis, pendingKey) as Promise<{ status: string; message?: string }>;
        return pending;
    }, PENDING_COMPACTION_KEY);
}

test.describe('CRDT persistence with native IndexedDB', () => {
    test('aborts an in-flight old generation transaction before replacement commit', async ({ context }) => {
        const realmA = await openRealm(context);
        const realmB = await openRealm(context);
        await clearCrdtDatabase(realmA);
        await resetAndCompact(realmA, 'baseline');
        await expect(loadProject(realmB)).resolves.toBe(true);

        await installReadwriteTransactionGate(realmA);
        await beginBlockedCompaction(realmA);
        await expect(abortGenerationAndCommitReplacement(realmA)).resolves.toEqual({ status: 'resolved' });

        await expect(loadProject(realmB)).resolves.toBe(true);
        const durableRoot = await readRoot(realmB);
        expect(durableRoot).toMatchObject({ replacementGeneration: true });
        expect(durableRoot).not.toHaveProperty('abortedGeneration');
    });

    test('merges same-lineage realms and recovers a stale different-lineage root without replacing main', async ({
        context,
    }) => {
        const realmA = await openRealm(context);
        const realmB = await openRealm(context);
        await clearCrdtDatabase(realmA);
        await resetAndCompact(realmA, 'baseline');
        await expect(loadProject(realmB)).resolves.toBe(true);

        await mutateAndCompact(realmA, 'sameLineageA', true);
        await mutateAndCompact(realmB, 'sameLineageB', true);
        await expect(loadProject(realmA)).resolves.toBe(true);
        await expect(readRoot(realmA)).resolves.toMatchObject({ sameLineageA: true, sameLineageB: true });

        await transitionLineage(realmA, 'main', 'feature-native', 'feature');
        await expect(loadProject(realmB)).resolves.toBe(true);
        await transitionLineage(realmA, 'feature-native', 'main', 'main');

        await realmB.evaluate(async () => {
            const { automergeRepository } =
                await import('/src/modules/CrdtDocument/repositories/automergeRepository.ts');
            automergeRepository.changeDoc('root', (doc: Record<string, unknown>) => {
                doc.staleFeatureEdit = true;
            });
        });
        await expect(compactOutcome(realmB)).resolves.toEqual({ name: 'none', message: '' });
        await expect(compactOutcome(realmB)).resolves.toEqual({ name: 'none', message: '' });
        const notifications = await readNotifications(realmB);
        expect(notifications).toHaveLength(1);
        expect(notifications[0]).toMatchObject({
            message: 'Another tab changed the active branch. Your edits here are being saved to "Recovered branch".',
            level: 'warning',
        });

        await expect(loadProject(realmB)).resolves.toBe(true);
        const durableMain = await readRoot(realmB);
        expect(durableMain).toMatchObject({ lineageMarker: 'main' });
        expect(durableMain).not.toHaveProperty('staleFeatureEdit');

        const recoveredBranch = await realmB.evaluate(async () => {
            const [{ branchStore }, { automergeRepository }] = await Promise.all([
                import('/src/modules/CrdtDocument/stores/index.ts'),
                import('/src/modules/CrdtDocument/repositories/automergeRepository.ts'),
            ]);
            const state = branchStore.value;
            if (state === null) {
                throw new Error('Expected branch state');
            }
            const branch = state.branches.find((entry) => entry.branchId === 'feature-native');
            if (branch === undefined) {
                throw new Error('Expected the recovered feature branch');
            }
            const doc = automergeRepository.getDoc(branch.rootDocId);
            return {
                activeBranchId: state.activeBranchId,
                name: branch.name,
                data: doc === undefined ? null : structuredClone(doc),
            };
        });
        expect(recoveredBranch).toMatchObject({
            activeBranchId: 'main',
            name: 'Recovered branch',
            data: { lineageMarker: 'feature', staleFeatureEdit: true },
        });
    });
});
