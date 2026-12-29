import { beforeEach, describe, it, expect, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { openPluginGui as openPluginGuiRepo } from '../../../repositories/pluginBridge/openPluginGui';
import { defaultPluginGuiState, pluginGuiStore } from '../../../stores/pluginGuiStore';
import * as subject from '../openPluginGui';
import { pluginGuiOpenAttempts, pluginGuiShownWindowLabels } from '../pluginGuiState';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../../../repositories/pluginBridge/openPluginGui', () => ({ openPluginGui: vi.fn() }));

const X11_REFUSAL =
    'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';

describe('openPluginGui', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pluginGuiStore.set(defaultPluginGuiState);
        pluginGuiOpenAttempts.clear();
        pluginGuiShownWindowLabels.clear();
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

    it('tells the musician why an editor was refused, in the words of the host', async () => {
        vi.mocked(openPluginGuiRepo).mockRejectedValue(new Error(X11_REFUSAL));

        await subject.openPluginGui('inst-1');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(X11_REFUSAL, 'error');
    });

    it('tells the musician again when a second click is refused', async () => {
        vi.mocked(openPluginGuiRepo).mockRejectedValue(new Error(X11_REFUSAL));

        await Promise.all([subject.openPluginGui('inst-1'), subject.openPluginGui('inst-1')]);

        expect(vi.mocked(notifyUser).mock.calls).toEqual([
            [X11_REFUSAL, 'error'],
            [X11_REFUSAL, 'error'],
        ]);
    });

    it.each([
        { answer: 'the editor is already open', refusal: new Error('Plugin GUI is already open') },
        { answer: 'the editor opened', isOpen: true },
        { answer: 'the editor stayed closed without a refusal', isOpen: false },
    ])('notifies nothing when $answer', async ({ refusal, isOpen }) => {
        if (refusal) {
            vi.mocked(openPluginGuiRepo).mockRejectedValue(refusal);
        } else {
            vi.mocked(openPluginGuiRepo).mockResolvedValue({
                has_gui: true,
                is_open: isOpen,
                width: 0,
                height: 0,
                window_label: 'window-1',
            });
        }

        await subject.openPluginGui('inst-1');

        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('has already recorded the refusal when the notification fails', async () => {
        vi.mocked(openPluginGuiRepo).mockRejectedValue(new Error(X11_REFUSAL));
        vi.mocked(notifyUser).mockImplementationOnce(() => {
            throw new Error('no notification bus');
        });

        await expect(subject.openPluginGui('inst-1')).rejects.toThrow('no notification bus');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false, error: X11_REFUSAL });
    });
});
