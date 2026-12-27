import { afterEach, describe, expect, it, vi } from 'vitest';

import { installMultiDatabaseIndexedDb, releaseHeldIndexedDbWrites } from './multiDatabaseIndexedDb';
import { awaitBeforeSettlement, createIsolatedCaseRunner } from './saveIntegrationCaseScope';

describe('saveIntegrationCaseScope', () => {
    afterEach(() => {
        releaseHeldIndexedDbWrites();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('cancels an in-flight case, runs all onCancel cleanups, blocks post-await work, and drains tracked promises', async () => {
        const { runIsolatedCase, settleActiveCase } = createIsolatedCaseRunner();
        const events: string[] = [];
        const gate = Promise.withResolvers<void>();
        const background = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();

        const casePromise = runIsolatedCase(async (scope) => {
            scope.onCancel(() => {
                events.push('cleanup-1');
                throw new Error('cleanup failure should not block later cleanups');
            });
            scope.onCancel(() => {
                events.push('cleanup-2');
                gate.resolve();
            });
            void scope.track(
                background.promise.then(() => {
                    events.push('background-done');
                    return undefined;
                })
            );
            started.resolve();
            await scope.wait(new Promise<void>(() => undefined));
            scope.throwIfAborted();
            events.push('post-await-work');
        });
        const caseOutcome = expect(casePromise).rejects.toThrow('Test case cancelled during teardown');

        await started.promise;
        await expect(
            settleActiveCase(() => {
                events.push('release-fixtures');
                void gate.promise.then(() => {
                    background.resolve();
                    return undefined;
                });
            })
        ).rejects.toThrow('cleanup failure should not block later cleanups');

        await caseOutcome;
        expect(events).toEqual(['cleanup-1', 'cleanup-2', 'release-fixtures', 'background-done']);
    });

    it('skips post-await work when throwIfAborted runs after a manually resolved await', async () => {
        const { runIsolatedCase, settleActiveCase } = createIsolatedCaseRunner();
        const resumeBody = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        let postAwaitRan = false;

        const casePromise = runIsolatedCase(async (scope) => {
            started.resolve();
            await resumeBody.promise;
            scope.throwIfAborted();
            postAwaitRan = true;
        });
        const caseOutcome = expect(casePromise).rejects.toThrow('Test case cancelled during teardown');

        await started.promise;
        await settleActiveCase(() => {
            resumeBody.resolve();
        });

        await caseOutcome;
        expect(postAwaitRan).toBe(false);
    });

    it('resolves awaitBeforeSettlement when the event arrives first', async () => {
        const event = Promise.withResolvers<void>();
        const settled = Promise.withResolvers<void>();
        const waiting = awaitBeforeSettlement(event.promise, settled.promise, 'event was missed');
        event.resolve();
        await expect(waiting).resolves.toBeUndefined();
        settled.resolve();
    });

    it.each(['resolve', 'reject'] as const)(
        'rejects awaitBeforeSettlement with the named error when settled %ss first',
        async (mode) => {
            const event = Promise.withResolvers<void>();
            const settled = Promise.withResolvers<void>();
            const waiting = awaitBeforeSettlement(event.promise, settled.promise, 'missed expected event');
            if (mode === 'resolve') {
                settled.resolve();
            } else {
                settled.reject(new Error('underlying failure'));
            }
            await expect(waiting).rejects.toThrow('missed expected event');
            event.reject(new Error('released during teardown'));
        }
    );

    it('rejects awaitBeforeSettlement when its abort signal fires', async () => {
        const controller = new AbortController();
        const waiting = awaitBeforeSettlement(
            new Promise<void>(() => undefined),
            new Promise<void>(() => undefined),
            'missed expected event',
            controller.signal
        );
        controller.abort(new Error('Test case cancelled during teardown'));
        await expect(waiting).rejects.toThrow('Test case cancelled during teardown');
    });

    it('rejects pending IndexedDB waiters on teardown and avoids unhandled rejections when none exist', async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on('unhandledRejection', onUnhandled);
        try {
            const first = installMultiDatabaseIndexedDb();
            const audioPending = first.audioWriteSettlementPending();
            const namedPending = first.namedProjectWriteSettlementPending();
            const audioRejected = first.audioWriteRejected();
            releaseHeldIndexedDbWrites();

            await expect(audioPending).rejects.toThrow('IndexedDB fixture released during teardown');
            await expect(namedPending).rejects.toThrow('IndexedDB fixture released during teardown');
            await expect(audioRejected).rejects.toThrow('IndexedDB fixture released during teardown');

            installMultiDatabaseIndexedDb();
            releaseHeldIndexedDbWrites();
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('latches IndexedDB release against post-teardown pauses/waits and skips held writes after case abort', async () => {
        const writeCommitted = (databaseName: string, storeName: string, key: string, value: unknown): Promise<void> =>
            new Promise((resolve, reject) => {
                const openReq = indexedDB.open(databaseName, 1);
                openReq.onupgradeneeded = () => {
                    openReq.result.createObjectStore(storeName);
                };
                openReq.onerror = () => reject(openReq.error ?? new Error('open failed'));
                openReq.onsuccess = () => {
                    const tx = openReq.result.transaction(storeName, 'readwrite');
                    tx.objectStore(storeName).put(value, key);
                    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
                    tx.oncomplete = () => resolve();
                };
            });

        const fixture = installMultiDatabaseIndexedDb();
        releaseHeldIndexedDbWrites();

        fixture.pauseAudioWriteSettlements();
        fixture.pauseNamedProjectWriteSettlements();
        await expect(fixture.audioWriteSettlementPending()).rejects.toThrow(
            'IndexedDB fixture released during teardown'
        );
        await expect(fixture.namedProjectWriteSettlementPending()).rejects.toThrow(
            'IndexedDB fixture released during teardown'
        );
        await expect(fixture.audioWriteRejected()).rejects.toThrow('IndexedDB fixture released during teardown');

        await writeCommitted('sourdaw-audio', 'buffers', 'audio-1', { sample: 1 });
        await writeCommitted('sourdaw-projects', 'projects', 'project-1', '{"meta":{}}');
        expect(fixture.pendingAudioWriteSettlements()).toBe(0);
        expect(fixture.pendingNamedProjectWriteSettlements()).toBe(0);
        expect(fixture.get('sourdaw-audio', 'buffers', 'audio-1')).toEqual({ sample: 1 });
        expect(fixture.get('sourdaw-projects', 'projects', 'project-1')).toBe('{"meta":{}}');

        const { runIsolatedCase, settleActiveCase } = createIsolatedCaseRunner();
        const started = Promise.withResolvers<void>();
        const resumeBody = Promise.withResolvers<void>();
        let postPauseRan = false;
        const casePromise = runIsolatedCase(async (scope) => {
            started.resolve();
            await resumeBody.promise;
            scope.throwIfAborted();
            fixture.pauseNamedProjectWriteSettlements();
            postPauseRan = true;
        });
        const caseOutcome = expect(casePromise).rejects.toThrow('Test case cancelled during teardown');
        await started.promise;
        await settleActiveCase(() => {
            releaseHeldIndexedDbWrites();
            resumeBody.resolve();
        });
        await caseOutcome;
        expect(postPauseRan).toBe(false);
        expect(fixture.pendingNamedProjectWriteSettlements()).toBe(0);
    });
});
