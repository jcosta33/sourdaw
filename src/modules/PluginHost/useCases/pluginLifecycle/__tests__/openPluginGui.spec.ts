import { beforeEach, describe, it, expect, vi } from 'vitest';

import { desktopInvoke, desktopListen, isDesktopRuntime } from '#/utils/desktopBridge';

import { defaultPluginGuiState, pluginGuiStore } from '../../../stores/pluginGuiStore';
import * as subject from '../openPluginGui';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: vi.fn(),
    desktopInvoke: vi.fn(),
    desktopListen: vi.fn(),
}));

/** What `ipcRenderer.invoke` rejects with for a refusal from the main process. */
const overIpc = (refusal: string): Error =>
    new Error(`Error invoking remote method 'sourdaw:invoke:open_plugin_gui': Error: ${refusal}`);

const X11_REFUSAL =
    'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';

describe('openPluginGui', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pluginGuiStore.set(defaultPluginGuiState);
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopListen).mockResolvedValue(() => {});
    });

    it('should export openPluginGui', () => {
        expect(subject.openPluginGui).toBeDefined();
        const time = typeof subject.openPluginGui;
        expect(time === 'function' || time === 'object').toBe(true);
    });

    it('records an editor refused as already open as open, with the native text', async () => {
        vi.mocked(desktopInvoke).mockRejectedValue(overIpc('Plugin GUI is already open'));

        await subject.openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: true,
            error: 'Plugin GUI is already open',
        });
    });

    it('records an editor refused for want of X11 as closed, with the sentence for the musician', async () => {
        vi.mocked(desktopInvoke).mockRejectedValue(overIpc(X11_REFUSAL));

        await subject.openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false, error: X11_REFUSAL });
    });
});
