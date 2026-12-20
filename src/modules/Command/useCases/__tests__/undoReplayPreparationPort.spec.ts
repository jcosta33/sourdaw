import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CallbackUndoEntry } from '../../models/UndoEntry';
import { type UndoStoreState } from '../../stores/undoStore';

type PortModule = typeof import('../undoReplayPreparationPort');

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

describe('undoReplayPreparationPort', () => {
    let port: PortModule['undoReplayPreparationPort'];
    let runPreparedUndoReplay: PortModule['runPreparedUndoReplay'];
    let undoStore: { value: UndoStoreState | null; set: (state: UndoStoreState) => void };

    beforeEach(async () => {
        // A fresh module graph holds an unfilled port; the shared spec fixture only fills the first one.
        vi.resetModules();
        const [module, storeModule] = await Promise.all([
            import('../undoReplayPreparationPort'),
            import('../../stores/undoStore'),
        ]);
        port = module.undoReplayPreparationPort;
        runPreparedUndoReplay = module.runPreparedUndoReplay;
        undoStore = storeModule.undoStore;
        undoStore.set({ past: [], future: [] });
    });

    it('throws naming the port, the fill and its registrar, and runs no replay, while no provider is registered', async () => {
        const replay = vi.fn(() => Promise.resolve('replayed'));

        await expect(runPreparedUndoReplay({}, replay)).rejects.toThrow(
            'runPreparedUndoReplay: no replay preparation provider is registered'
        );
        await expect(runPreparedUndoReplay({}, replay)).rejects.toThrow(
            'undoReplayPreparationPort.setProvider() from initAudioBufferCacheAccess() in src/app/initAudioBufferCacheAccess.ts'
        );
        expect(replay).not.toHaveBeenCalled();
    });

    it('prepares before the replay and releases once it has settled', async () => {
        const order: string[] = [];
        port.setProvider(() => {
            order.push('prepare');
            return Promise.resolve({ status: 'ready', release: () => order.push('release') });
        });

        const result = await runPreparedUndoReplay({}, () => {
            order.push('replay');
            return Promise.resolve('done');
        });

        expect(result).toBe('done');
        expect(order).toEqual(['prepare', 'replay', 'release']);
    });

    it('runs the replay at once when the provider has nothing to ready', async () => {
        const provider = vi.fn(() => null);
        port.setProvider(provider);
        const replay = vi.fn(() => Promise.resolve('done'));

        const result = await runPreparedUndoReplay({}, replay);

        expect(provider).toHaveBeenCalledWith([], []);
        expect(replay).toHaveBeenCalledTimes(1);
        expect(result).toBe('done');
    });

    it('runs no replay when the provider refuses, tells the user why and rejects as blocked', async () => {
        const { AppActionBlockedError } = await import('../../errors/AppActionExecutionError');
        vi.mocked(notifyUser).mockClear();
        port.setProvider(() =>
            Promise.resolve({ status: 'refused', reason: 'the audio it restores is no longer stored' })
        );
        const replay = vi.fn(() => Promise.resolve('done'));

        const outcome = runPreparedUndoReplay({}, replay);

        await expect(outcome).rejects.toBeInstanceOf(AppActionBlockedError);
        await expect(outcome).rejects.toMatchObject({ reason: 'the audio it restores is no longer stored' });
        expect(replay).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Cannot replay this edit: the audio it restores is no longer stored',
            'warning'
        );
    });

    it('releases when the replay fails and rethrows its error', async () => {
        const release = vi.fn();
        port.setProvider(() => Promise.resolve({ status: 'ready', release }));

        await expect(runPreparedUndoReplay({}, () => Promise.reject(new Error('replay failed')))).rejects.toThrow(
            'replay failed'
        );
        expect(release).toHaveBeenCalledTimes(1);
    });

    it('a second fill replaces the first', async () => {
        const first = vi.fn(() => Promise.resolve({ status: 'ready' as const, release: () => undefined }));
        const second = vi.fn(() => Promise.resolve({ status: 'ready' as const, release: () => undefined }));
        port.setProvider(first);
        port.setProvider(second);

        await runPreparedUndoReplay({}, () => Promise.resolve());

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith([], []);
    });

    it.each(['null', 'ready'] as const)(
        'runs sibling prepareSiblingReplay observers around replay and runs afterReplay in finally when preparation is %s',
        async (mode) => {
            const events: string[] = [];
            port.setProvider(() => {
                if (mode === 'null') {
                    return null;
                }
                return Promise.resolve({ status: 'ready' as const, release: () => events.push('release') });
            });

            const makeEntry = (id: string): CallbackUndoEntry => ({
                id,
                kind: 'callback',
                label: id,
                timestamp: 0,
                source: 'manual',
                undo: () => undefined,
                redo: () => undefined,
                prepareSiblingReplay: () => {
                    events.push(`before:${id}`);
                    return () => {
                        events.push(`after:${id}`);
                    };
                },
            });

            const replaying = makeEntry('replaying');
            const siblingPast = makeEntry('past-sibling');
            const siblingFuture = makeEntry('future-sibling');
            undoStore.set({ past: [siblingPast, replaying], future: [siblingFuture] });

            await expect(
                runPreparedUndoReplay({ entries: [replaying] }, () => {
                    events.push('replay');
                    return Promise.reject(new Error('replay failed'));
                })
            ).rejects.toThrow('replay failed');

            const expectedEvents = [
                'before:past-sibling',
                'before:future-sibling',
                'replay',
                'after:past-sibling',
                'after:future-sibling',
            ];
            if (mode === 'ready') {
                expectedEvents.push('release');
            }
            expect(events).toEqual(expectedEvents);
        }
    );

    it('skips sibling prepareSiblingReplay observers when preparation is refused', async () => {
        port.setProvider(() => Promise.resolve({ status: 'refused', reason: 'missing audio' }));
        const prepareSiblingReplay = vi.fn();
        const sibling: CallbackUndoEntry = {
            id: 'sibling',
            kind: 'callback',
            label: 'sibling',
            timestamp: 0,
            source: 'manual',
            undo: () => undefined,
            redo: () => undefined,
            prepareSiblingReplay,
        };
        undoStore.set({ past: [sibling], future: [] });

        await expect(runPreparedUndoReplay({}, () => Promise.resolve('done'))).rejects.toThrow('missing audio');
        expect(prepareSiblingReplay).not.toHaveBeenCalled();
    });
});
