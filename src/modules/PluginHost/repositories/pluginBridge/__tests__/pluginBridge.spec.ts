import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    isDesktopRuntime,
    desktopAddPluginFolder,
    desktopCancelPluginScan,
    desktopInvoke,
    desktopListen,
} from '#/utils/desktopBridge';

import { addPluginFolder } from '../addPluginFolder';
import { cancelPluginScan } from '../cancelPluginScan';
import { getPluginFolderGrants } from '../getPluginFolderGrants';
import { isScanPathAuthorized } from '../isScanPathAuthorized';
import { loadPlugin } from '../loadPlugin';
import { onPluginLatencyChanged } from '../onPluginLatencyChanged';
import { revokePluginFolderGrant } from '../revokePluginFolderGrant';
import { scanPlugins } from '../scanPlugins';
import { setPluginBypass } from '../setPluginBypass';
import { setPluginParameter } from '../setPluginParameter';
import { unloadPlugin } from '../unloadPlugin';

import type { PluginLatencyChange } from '../types';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: vi.fn(),
    desktopAddPluginFolder: vi.fn(),
    desktopCancelPluginScan: vi.fn(),
    desktopInvoke: vi.fn(),
    desktopListen: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: vi.fn() } }));

describe('pluginBridge repository', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe('loadPlugin', () => {
        it('should return unavailable in browser', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            const result = await loadPlugin('p1', 'i1');
            expect(result.name).toBe('Unavailable');
            expect(desktopInvoke).not.toHaveBeenCalled();
        });

        it('should invoke the desktop command', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            const mockInstance = { instance_id: 'i1', name: 'FabFilter Pro-Q 3' };
            vi.mocked(desktopInvoke).mockResolvedValue(mockInstance);

            const result = await loadPlugin('p1', 'i1');
            expect(desktopInvoke).toHaveBeenCalledWith('load_plugin', {
                pluginId: 'p1',
                instanceId: 'i1',
            });
            expect(result).toEqual(mockInstance);
        });

        it('passes the committed device and digest of the decoded saved bytes to native activation', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({ disposition: 'adopted' });

            await loadPlugin('p1', 'i1', { projectId: 'project', deviceId: 'device', stateChunk: 'c2F2ZWQ=' });

            expect(desktopInvoke).toHaveBeenCalledWith('load_plugin', {
                pluginId: 'p1',
                instanceId: 'i1',
                reload: {
                    projectId: 'project',
                    deviceId: 'device',
                    savedStateSha256: 'd81c55f49c5bb0d36bc11e3966ec4efab66f8dfefbbc1761161ca9d230e5466a',
                },
            });
        });
    });

    describe('unloadPlugin', () => {
        it('should invoke the desktop command', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({ unloadedInstanceIds: ['i1'], errors: [], reports: [] });
            await unloadPlugin('i1');
            expect(desktopInvoke).toHaveBeenCalledWith('unload_plugin', { instanceId: 'i1' });
        });

        it('parses the released strip reports the reply carries', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({
                unloadedInstanceIds: ['i1'],
                errors: [],
                reports: [{ kind: 'track', id: 'lead', deviceIds: ['comp', 'limiter'] }],
            });

            const result = await unloadPlugin('i1');

            expect(result.reports).toEqual([{ kind: 'track', id: 'lead', deviceIds: ['comp', 'limiter'] }]);
        });

        it('throws on a malformed strip report instead of handing a foreign module bad ids', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({
                unloadedInstanceIds: ['i1'],
                errors: [],
                reports: [{ kind: 'track', id: 'lead', deviceIds: [7] }],
            });

            await expect(unloadPlugin('i1')).rejects.toThrow('Invalid unload_plugin response');
        });

        it('answers the browser result when the native host is not available', async () => {
            // A shell whose addon never loaded has no native instances to
            // retire, so an unload there is the browser's no-op — not a failure
            // that project activation must recover from.
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockRejectedValue(
                new Error('unload_plugin rejected: the native host is not available')
            );

            await expect(unloadPlugin()).resolves.toEqual({ unloadedInstanceIds: [], errors: [], reports: [] });
            await expect(unloadPlugin('i1')).resolves.toEqual({
                unloadedInstanceIds: ['i1'],
                errors: [],
                reports: [],
            });
        });

        it('still rejects an ordinary unload failure', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockRejectedValue(new Error('engine lock poisoned'));

            await expect(unloadPlugin('i1')).rejects.toThrow('engine lock poisoned');
        });
    });

    describe('scanPlugins', () => {
        it('reports that no scan ran in the browser instead of an empty result', async () => {
            // The browser answer must not look like an enumeration: an empty
            // `plugins` array is a legitimate desktop result, and the store
            // write decision turns on telling the two apart.
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            const attempt = await scanPlugins(['/path']);
            expect(attempt).toEqual({ ran: false, reason: 'Plugin scanning requires the desktop app' });
            expect(desktopInvoke).not.toHaveBeenCalled();
        });

        it('should invoke the desktop command', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({ plugins: [], errors: [], scan_duration_ms: 10 });
            const attempt = await scanPlugins(['/path']);
            expect(desktopInvoke).toHaveBeenCalledWith('scan_plugins', { paths: ['/path'] });
            expect(attempt).toEqual({ ran: true, result: { plugins: [], errors: [], scan_duration_ms: 10 } });
        });

        it('forwards an explicit retry request, unlike the default call', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({ plugins: [], errors: [], scan_duration_ms: 10 });
            await scanPlugins(['/path'], true);
            expect(desktopInvoke).toHaveBeenCalledWith('scan_plugins', { paths: ['/path'], retryQuarantined: true });
        });

        it('forwards startOffset when provided', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue({ plugins: [], errors: [], scan_duration_ms: 10 });
            await scanPlugins(['/path'], false, 64);
            expect(desktopInvoke).toHaveBeenCalledWith('scan_plugins', { paths: ['/path'], startOffset: 64 });
        });
    });

    describe('cancelPluginScan', () => {
        it('returns false outside desktop runtime', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            await expect(cancelPluginScan()).resolves.toBe(false);
            expect(desktopCancelPluginScan).not.toHaveBeenCalled();
        });

        it('delegates to desktopCancelPluginScan on desktop runtime', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopCancelPluginScan).mockResolvedValue(true);
            await expect(cancelPluginScan()).resolves.toBe(true);
            expect(desktopCancelPluginScan).toHaveBeenCalledTimes(1);
        });
    });

    describe('setPluginParameter', () => {
        it('should invoke the desktop command', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            await setPluginParameter({ instanceId: 'i1', paramId: 0, value: 0.5 });
            expect(desktopInvoke).toHaveBeenCalledWith('set_plugin_parameter', {
                instanceId: 'i1',
                paramId: 0,
                value: 0.5,
            });
        });
    });

    describe('setPluginBypass', () => {
        it('addresses the native graph by instance id, the key both sides share', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            await setPluginBypass({ instanceId: 'i1', bypassed: true });
            expect(desktopInvoke).toHaveBeenCalledWith('set_plugin_bypass', {
                instanceId: 'i1',
                bypassed: true,
            });
        });

        it('stays off the wire in the browser, where there is no native graph', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            await setPluginBypass({ instanceId: 'i1', bypassed: true });
            expect(desktopInvoke).not.toHaveBeenCalled();
        });
    });

    describe('isScanPathAuthorized', () => {
        it('refuses every path outside the desktop app, where there is no policy to ask', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);

            expect(await isScanPathAuthorized('/any/path')).toBe(false);
            expect(desktopInvoke).not.toHaveBeenCalled();
        });

        it('asks the native scan policy for the verdict the add-path gate runs on', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue(true);

            expect(await isScanPathAuthorized('/root/child')).toBe(true);
            expect(desktopInvoke).toHaveBeenCalledWith('is_scan_path_authorized', { path: '/root/child' });
        });
    });

    describe('plugin folder grants', () => {
        it('refuses an add outside the desktop app without reaching for a bridge', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);

            expect(await addPluginFolder()).toEqual({
                status: 'refused',
                reason: 'Plugin folders can be added only in the desktop app.',
            });
            expect(desktopAddPluginFolder).not.toHaveBeenCalled();
        });

        it('asks the shell to pick and grant, sending no path', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopAddPluginFolder).mockResolvedValue({ status: 'granted', path: '/Users/me/Plugins' });

            expect(await addPluginFolder()).toEqual({ status: 'granted', path: '/Users/me/Plugins' });
            expect(vi.mocked(desktopAddPluginFolder).mock.calls).toEqual([[]]);
            expect(desktopInvoke).not.toHaveBeenCalled();
        });

        it('lists no grants outside the desktop app', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);

            expect(await getPluginFolderGrants()).toEqual([]);
            expect(desktopInvoke).not.toHaveBeenCalled();
        });

        it('reads the grants from the native side', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            const grants = [{ path: '/Users/me/Plugins', unavailable_reason: null }];
            vi.mocked(desktopInvoke).mockResolvedValue(grants);

            expect(await getPluginFolderGrants()).toEqual(grants);
            expect(desktopInvoke).toHaveBeenCalledWith('get_plugin_folder_grants');
        });

        it('revokes one grant by path, and nothing outside the desktop app', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            await revokePluginFolderGrant('/Users/me/Plugins');
            expect(desktopInvoke).not.toHaveBeenCalled();

            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(desktopInvoke).mockResolvedValue(undefined);
            await revokePluginFolderGrant('/Users/me/Plugins');
            expect(desktopInvoke).toHaveBeenCalledWith('revoke_plugin_folder_grant', { path: '/Users/me/Plugins' });
        });
    });

    describe('onPluginLatencyChanged', () => {
        it('does not subscribe outside the desktop app and returns a usable unlisten', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            const handler = vi.fn<(change: PluginLatencyChange) => void>();

            const unlisten = await onPluginLatencyChanged(handler);

            expect(desktopListen).not.toHaveBeenCalled();
            expect(() => unlisten()).not.toThrow();
            expect(handler).not.toHaveBeenCalled();
        });

        it('unwraps the native event envelope and hands the change to the handler', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            let emit: ((payload: unknown) => void) | undefined;
            const unlistenSpy = vi.fn();
            vi.mocked(desktopListen).mockImplementation((_event, listener) => {
                emit = listener;
                return Promise.resolve(unlistenSpy);
            });
            const handler = vi.fn<(change: PluginLatencyChange) => void>();

            const unlisten = await onPluginLatencyChanged(handler);

            expect(desktopListen).toHaveBeenCalledWith('plugin-latency-changed', expect.any(Function));
            emit?.({ payload: { instance_id: 'inst-1', latency_ms: 12.5 } });
            expect(handler).toHaveBeenCalledWith({ instance_id: 'inst-1', latency_ms: 12.5 });

            expect(unlisten).toBe(unlistenSpy);
        });

        it('drops malformed payloads instead of reporting a non-numeric latency', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            let emit: ((payload: unknown) => void) | undefined;
            vi.mocked(desktopListen).mockImplementation((_event, listener) => {
                emit = listener;
                return Promise.resolve(() => {});
            });
            const handler = vi.fn<(change: PluginLatencyChange) => void>();

            await onPluginLatencyChanged(handler);

            emit?.({ payload: { instance_id: 'inst-1', latency_ms: 'lots' } });
            emit?.({ payload: { instance_id: 'inst-1' } });
            emit?.({ payload: { instance_id: 7, latency_ms: 3 } });
            emit?.({ payload: null });
            emit?.({});

            expect(handler).not.toHaveBeenCalled();

            emit?.({ payload: { instance_id: 'inst-1', latency_ms: 0 } });
            expect(handler).toHaveBeenCalledWith({ instance_id: 'inst-1', latency_ms: 0 });
        });
    });
});
