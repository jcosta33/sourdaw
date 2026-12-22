import { beforeEach, describe, it, expect, vi } from 'vitest';

import { openPluginGui as openPluginGuiRepo } from '../../../repositories/pluginBridge/openPluginGui';
import { defaultPluginGuiState, pluginGuiStore } from '../../../stores/pluginGuiStore';
import * as subject from '../openPluginGui';

vi.mock('../../../repositories/pluginBridge/openPluginGui', () => ({ openPluginGui: vi.fn() }));

const X11_REFUSAL =
    'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';

describe('openPluginGui', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pluginGuiStore.set(defaultPluginGuiState);
    });

    it('should export openPluginGui', () => {
        expect(subject.openPluginGui).toBeDefined();
        const time = typeof subject.openPluginGui;
        expect(time === 'function' || time === 'object').toBe(true);
    });

    it('records an editor refused as already open as open, with the native text', async () => {
        vi.mocked(openPluginGuiRepo).mockRejectedValue(new Error('Plugin GUI is already open'));

        await subject.openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: true,
            error: 'Plugin GUI is already open',
        });
    });

    it('records an editor refused for want of X11 as closed, with the sentence for the musician', async () => {
        vi.mocked(openPluginGuiRepo).mockRejectedValue(new Error(X11_REFUSAL));

        await subject.openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false, error: X11_REFUSAL });
    });
});
