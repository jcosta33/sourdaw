import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setCrumbsMode } from '../setCrumbsMode';

const mocks = vi.hoisted(() => ({ desktop: vi.fn(), invoke: vi.fn() }));
vi.mock('#/utils/desktopBridge', () => ({ isDesktopRuntime: mocks.desktop, desktopInvoke: mocks.invoke }));

describe('setCrumbsMode', () => {
    beforeEach(() => {
        mocks.desktop.mockReset().mockReturnValue(true);
        mocks.invoke.mockReset();
    });

    it('applies a newer choice after a pending restore on the same device, while other devices proceed', async () => {
        const restore = Promise.withResolvers<void>();
        const effects: Array<{ instanceId: string; mode: string }> = [];
        mocks.invoke.mockImplementation(async (_command, args: { instanceId: string; mode: string }) => {
            if (args.instanceId === 'restored' && args.mode === 'slice') {
                await restore.promise;
            }
            effects.push(args);
        });

        const restoring = setCrumbsMode('restored', 'slice');
        const liveChoice = setCrumbsMode('restored', 'drum');
        await setCrumbsMode('other', 'warp');
        restore.resolve();
        await Promise.all([restoring, liveChoice]);

        expect(effects).toEqual([
            { instanceId: 'other', mode: 'warp' },
            { instanceId: 'restored', mode: 'slice' },
            { instanceId: 'restored', mode: 'drum' },
        ]);
        expect(mocks.invoke).toHaveBeenCalledWith('set_crumbs_mode', { instanceId: 'restored', mode: 'drum' });
    });

    it('propagates a failed write to its caller and still applies the next queued mode', async () => {
        const restore = Promise.withResolvers<void>();
        const error = new Error('native refused');
        mocks.invoke.mockReturnValueOnce(restore.promise).mockResolvedValue(undefined);

        const restoring = setCrumbsMode('restored', 'slice');
        const failure = expect(restoring).rejects.toBe(error);
        const liveChoice = setCrumbsMode('restored', 'drum');
        restore.reject(error);
        await failure;
        await liveChoice;

        expect(mocks.invoke).toHaveBeenNthCalledWith(2, 'set_crumbs_mode', { instanceId: 'restored', mode: 'drum' });
    });
});
