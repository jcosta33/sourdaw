import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
    stopPlayback: vi.fn(),
    resetAudioGraph: vi.fn(),
    clearRuntimeCachedAudioBuffers:
        vi.fn<typeof import('#/modules/AudioEngine/useCases').clearRuntimeCachedAudioBuffers>(),
    disarmRetrospectiveCapture: vi.fn(),
    retractEveryEngineAttachment: vi.fn(),
    unloadPlugin: vi.fn(),
    repairRuntimeGraphFromProject: vi.fn(),
    beginProjectSessionPluginRetirement: vi.fn(),
    retire: vi.fn(),
    reopen: vi.fn(),
    release: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    stopPlayback: runtime.stopPlayback,
    repairRuntimeGraphFromProject: runtime.repairRuntimeGraphFromProject,
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    resetAudioGraph: runtime.resetAudioGraph,
    clearRuntimeCachedAudioBuffers: runtime.clearRuntimeCachedAudioBuffers,
    disarmRetrospectiveCapture: runtime.disarmRetrospectiveCapture,
    engineAttachmentTracking: { read: () => ({ retractEveryAttachment: runtime.retractEveryEngineAttachment }) },
}));
vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    beginProjectSessionPluginRetirement: runtime.beginProjectSessionPluginRetirement,
}));

describe('quiesceProjectSession', () => {
    beforeEach(() => {
        vi.resetModules();
        runtime.stopPlayback.mockReset();
        runtime.resetAudioGraph.mockReset();
        runtime.clearRuntimeCachedAudioBuffers.mockReset().mockResolvedValue(undefined);
        runtime.disarmRetrospectiveCapture.mockReset();
        runtime.unloadPlugin.mockReset();
        runtime.repairRuntimeGraphFromProject.mockReset();
        runtime.beginProjectSessionPluginRetirement.mockReset().mockImplementation(async () => ({
            retire: runtime.retire,
            reopen: runtime.reopen,
            release: runtime.release,
        }));
        runtime.retire.mockReset().mockImplementation(() => runtime.unloadPlugin());
        runtime.reopen.mockReset();
        runtime.release.mockReset();
    });

    it('stops playback, drops the live graph, then unloads project plugin instances', async () => {
        const order: string[] = [];
        runtime.stopPlayback.mockImplementation(async () => order.push('stop'));
        runtime.clearRuntimeCachedAudioBuffers.mockImplementation(async () => {
            order.push('materials');
        });
        runtime.resetAudioGraph.mockImplementation(() => order.push('graph'));
        runtime.unloadPlugin.mockImplementation(async () => order.push('plugins'));

        const { quiesceProjectSession } = await import('../quiesceProjectSession');
        await expect(
            quiesceProjectSession(1, async () => {
                order.push('commit');
                return true;
            })
        ).resolves.toBe('success');

        expect(order).toEqual(['stop', 'commit', 'materials', 'graph', 'plugins']);
        expect(runtime.clearRuntimeCachedAudioBuffers).toHaveBeenCalledWith({ retainRuntimeBuffers: true });
    });

    it('awaits material retirement after the destructive handshake and before graph or plugin teardown', async () => {
        let releaseRetirement!: () => void;
        runtime.clearRuntimeCachedAudioBuffers.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    releaseRetirement = resolve;
                })
        );
        const committed = vi.fn(async () => true);
        const { quiesceProjectSession } = await import('../quiesceProjectSession');
        const quiescing = quiesceProjectSession(31, committed);
        await vi.waitFor(() => expect(runtime.clearRuntimeCachedAudioBuffers).toHaveBeenCalledOnce());
        try {
            expect(committed).toHaveBeenCalledOnce();
            expect(committed.mock.invocationCallOrder[0]!).toBeLessThan(
                runtime.clearRuntimeCachedAudioBuffers.mock.invocationCallOrder[0]!
            );
            expect(runtime.beginProjectSessionPluginRetirement).toHaveBeenCalledOnce();
            expect(runtime.beginProjectSessionPluginRetirement.mock.invocationCallOrder[0]!).toBeLessThan(
                runtime.clearRuntimeCachedAudioBuffers.mock.invocationCallOrder[0]!
            );
            expect(runtime.resetAudioGraph).not.toHaveBeenCalled();
            expect(runtime.retire).not.toHaveBeenCalled();
            expect(runtime.unloadPlugin).not.toHaveBeenCalled();
        } finally {
            releaseRetirement();
        }
        await expect(quiescing).resolves.toBe('success');
        expect(runtime.resetAudioGraph).toHaveBeenCalledOnce();
        expect(runtime.retire).toHaveBeenCalledOnce();
    });

    it('repairs a refused material retirement before graph or plugin teardown', async () => {
        runtime.clearRuntimeCachedAudioBuffers.mockRejectedValueOnce(new Error('material reader still active'));
        const { quiesceProjectSession } = await import('../quiesceProjectSession');

        await expect(quiesceProjectSession(32, async () => true)).resolves.toBe('rejected');

        expect(runtime.resetAudioGraph).not.toHaveBeenCalled();
        expect(runtime.retire).not.toHaveBeenCalled();
        expect(runtime.unloadPlugin).not.toHaveBeenCalled();
        expect(runtime.reopen).toHaveBeenCalledOnce();
        expect(runtime.repairRuntimeGraphFromProject).toHaveBeenCalledOnce();
        await expect(quiesceProjectSession(33, async () => true)).resolves.toBe('success');
    });

    it('fails closed before destructive teardown and repairs the reusable runtime after plugin unload rejection', async () => {
        runtime.stopPlayback.mockRejectedValueOnce(new Error('transport unavailable'));
        let { quiesceProjectSession } = await import('../quiesceProjectSession');

        await expect(quiesceProjectSession(1)).resolves.toBe('rejected');
        expect(runtime.resetAudioGraph).not.toHaveBeenCalled();

        vi.resetModules();
        runtime.stopPlayback.mockReset().mockResolvedValue(undefined);
        runtime.resetAudioGraph.mockReset();
        runtime.unloadPlugin.mockReset().mockRejectedValueOnce(new Error('plugin release failed'));
        runtime.repairRuntimeGraphFromProject.mockResolvedValue(undefined);
        ({ quiesceProjectSession } = await import('../quiesceProjectSession'));

        await expect(quiesceProjectSession(1)).resolves.toBe('rejected');
        expect(runtime.repairRuntimeGraphFromProject).toHaveBeenCalledOnce();
        expect(runtime.reopen).toHaveBeenCalledOnce();
        runtime.unloadPlugin.mockResolvedValue(undefined);
        await expect(quiesceProjectSession(2)).resolves.toBe('success');
        expect(runtime.resetAudioGraph).toHaveBeenCalledTimes(2);
    });

    it('recovers from a rejected commitment handshake and lets a later Close retry', async () => {
        runtime.stopPlayback.mockResolvedValue(undefined);
        runtime.unloadPlugin.mockResolvedValue(undefined);
        const { quiesceProjectSession } = await import('../quiesceProjectSession');

        await expect(
            quiesceProjectSession(1, async () => Promise.reject(new Error('main window replaced')))
        ).resolves.toBe('rejected');
        expect(runtime.resetAudioGraph).not.toHaveBeenCalled();

        await expect(quiesceProjectSession(2, async () => true)).resolves.toBe('success');
        expect(runtime.resetAudioGraph).toHaveBeenCalledTimes(1);
    });

    it('repairs a started teardown when close authority is revoked while plugin retirement is pending', async () => {
        runtime.stopPlayback.mockResolvedValue(undefined);
        let releasePlugin!: () => void;
        runtime.unloadPlugin.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    releasePlugin = resolve;
                })
        );
        runtime.repairRuntimeGraphFromProject.mockResolvedValue(undefined);
        const { cancelProjectSessionQuiesce } = await import('../cancelProjectSessionQuiesce');
        const { quiesceProjectSession } = await import('../quiesceProjectSession');

        const quiescing = quiesceProjectSession(7, async () => true);
        await vi.waitFor(() => expect(runtime.unloadPlugin).toHaveBeenCalledOnce());
        const cancelling = cancelProjectSessionQuiesce(7);
        releasePlugin();

        await expect(quiescing).resolves.toBe('rejected');
        await expect(cancelling).resolves.toBe('rejected');
        expect(runtime.repairRuntimeGraphFromProject).toHaveBeenCalledOnce();
    });

    it('ignores a stale cancellation and blocks retry until the matching cancelled teardown repairs', async () => {
        runtime.stopPlayback.mockResolvedValue(undefined);
        runtime.unloadPlugin.mockResolvedValue(undefined);
        let releaseRepair!: () => void;
        runtime.repairRuntimeGraphFromProject.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    releaseRepair = resolve;
                })
        );
        const { cancelProjectSessionQuiesce } = await import('../cancelProjectSessionQuiesce');
        const { quiesceProjectSession } = await import('../quiesceProjectSession');

        await expect(quiesceProjectSession(11, async () => true)).resolves.toBe('success');
        const cancelling = cancelProjectSessionQuiesce(11);
        await expect(quiesceProjectSession(12, async () => true)).resolves.toBe('rejected');
        await expect(cancelProjectSessionQuiesce(10)).resolves.toBe('rejected');
        expect(runtime.repairRuntimeGraphFromProject).toHaveBeenCalledOnce();

        releaseRepair();
        await expect(cancelling).resolves.toBe('rejected');
        await expect(quiesceProjectSession(12, async () => true)).resolves.toBe('success');
    });

    it('publishes the Project recovery-failure surface and keeps close admission locked when repair also fails', async () => {
        runtime.stopPlayback.mockResolvedValue(undefined);
        runtime.unloadPlugin.mockRejectedValue(new Error('unload failed'));
        runtime.repairRuntimeGraphFromProject.mockRejectedValueOnce(new Error('repair failed'));
        const { projectLoadFailureStore } = await import('../../../stores/projectLoadFailureStore');
        const { quiesceProjectSession } = await import('../quiesceProjectSession');

        await expect(quiesceProjectSession(21, async () => true)).resolves.toBe('terminal');
        expect(runtime.retire).toHaveBeenCalledTimes(2);
        expect(projectLoadFailureStore.value?.message).toMatch(/could not safely restore/u);
        await expect(quiesceProjectSession(22, async () => true)).resolves.toBe('terminal');
    });
});
