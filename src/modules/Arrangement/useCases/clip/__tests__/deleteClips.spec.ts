import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type executeAppActionBatch } from '#/modules/Command/useCases';

type BatchResult = Awaited<ReturnType<typeof executeAppActionBatch>>;

const { mockExecuteAppActionBatch, mockNotifyUser, mockLogError } = vi.hoisted(() => ({
    mockExecuteAppActionBatch: vi.fn<(...args: unknown[]) => Promise<BatchResult>>(),
    mockNotifyUser: vi.fn(),
    mockLogError: vi.fn(),
}));

vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: () => ({
        tracks: [
            { id: 't1', clips: [{ id: 'c1' }, { id: 'c2' }] },
            { id: 't2', clips: [{ id: 'c3' }] },
        ],
    }),
}));
vi.mock('#/modules/Command/useCases', () => ({ executeAppActionBatch: mockExecuteAppActionBatch }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mockNotifyUser }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { error: mockLogError } }));

import { deleteClips } from '../deleteClips';

describe('deleteClips', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockExecuteAppActionBatch.mockResolvedValue({ status: 'committed', actions: [] });
    });

    it('removes the named clips in one batch, in the order given, skipping ids no clip carries', async () => {
        await expect(deleteClips(['c3', 'gone', 'c1'])).resolves.toBe(true);

        expect(mockExecuteAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                { type: 'removeClip', payload: { clipId: 'c3' } },
                { type: 'removeClip', payload: { clipId: 'c1' } },
            ],
            { groupId: expect.stringMatching(/^delete-clips-.+/), groupLabel: 'Delete 2 clips', source: 'manual' }
        );
        expect(mockNotifyUser).not.toHaveBeenCalled();
    });

    it('labels a lone clip in the singular', async () => {
        await deleteClips(['c2']);

        expect(mockExecuteAppActionBatch).toHaveBeenCalledWith([{ type: 'removeClip', payload: { clipId: 'c2' } }], {
            groupId: expect.any(String),
            groupLabel: 'Delete 1 clip',
            source: 'manual',
        });
    });

    it('mints a fresh undo group for every gesture', async () => {
        await deleteClips(['c1', 'c2']);
        await deleteClips(['c1', 'c2']);

        const [first, second] = mockExecuteAppActionBatch.mock.calls.map(
            (call) => (call[1] as { groupId: string }).groupId
        );
        expect(second).not.toBe(first);
    });

    it('dispatches nothing when no named clip exists', async () => {
        await expect(deleteClips(['gone'])).resolves.toBe(false);

        expect(mockExecuteAppActionBatch).not.toHaveBeenCalled();
    });

    it.each(['rejected', 'conflicted'] as const)('tells the user why a %s gesture deleted nothing', async (status) => {
        mockExecuteAppActionBatch.mockResolvedValue({ status, reason: 'Clip "c1" is locked', actions: [] });

        await expect(deleteClips(['c1', 'c2'])).resolves.toBe(false);

        expect(mockNotifyUser).toHaveBeenCalledExactlyOnceWith(
            'Delete 2 clips was refused: Clip "c1" is locked',
            'warning'
        );
    });

    it.each(['failed', 'cancelled'] as const)('rejects with the reason when the batch %s', async (status) => {
        mockExecuteAppActionBatch.mockResolvedValue({ status, reason: 'handler threw', actions: [] });

        await expect(deleteClips(['c1'])).rejects.toThrow('Delete 1 clip failed: handler threw');
        expect(mockNotifyUser).not.toHaveBeenCalled();
    });

    it('warns when the deletion committed but its history or save failed', async () => {
        mockExecuteAppActionBatch.mockResolvedValue({
            status: 'committed-with-warning',
            warning: 'history port threw',
            actions: [],
        });

        await expect(deleteClips(['c1', 'c2'])).resolves.toBe(true);

        expect(mockNotifyUser).toHaveBeenCalledExactlyOnceWith(
            'Delete 2 clips committed with a project warning: history port threw',
            'warning'
        );
    });

    it('logs and warns about an uncertain commit instead of claiming the deletion', async () => {
        mockExecuteAppActionBatch.mockResolvedValue({ status: 'ambiguous', reason: 'receipt lost', actions: [] });

        await expect(deleteClips(['c1'])).resolves.toBe(false);

        expect(mockLogError).toHaveBeenCalledExactlyOnceWith(
            new Error('Delete 1 clip has an uncertain committed outcome: receipt lost')
        );
        expect(mockNotifyUser).toHaveBeenCalledExactlyOnceWith(
            'Delete 1 clip may have committed: receipt lost',
            'warning'
        );
    });
});
