import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { openPluginGui } from '../openPluginGui';

vi.mock('#/utils/desktopBridge', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/desktopBridge')>()),
    isDesktopRuntime: vi.fn(),
    desktopInvoke: vi.fn(),
}));

const PREFIX = "Error invoking remote method 'sourdaw:invoke:open_plugin_gui': ";

const refusalOf = async (rejection: Error): Promise<unknown> => {
    vi.mocked(desktopInvoke).mockRejectedValue(rejection);
    return openPluginGui('inst-1').then(
        () => {
            throw new Error('the open was expected to be refused');
        },
        (error: unknown) => error
    );
};

describe('openPluginGui refusals', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
    });

    it.each(['Error: ', 'TypeError: '])('removes the "%s" name Electron adds and keeps the cause', async (name) => {
        const rejection = new Error(`${PREFIX}${name}Plugin GUI is already open`);

        const refusal = await refusalOf(rejection);

        expect(refusal).toMatchObject({ message: 'Plugin GUI is already open', cause: rejection });
    });

    it('keeps a refusal of several sentences and a command-line flag whole', async () => {
        const sentence =
            'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';

        const refusal = await refusalOf(new Error(`${PREFIX}Error: ${sentence}`));

        expect(refusal).toMatchObject({ message: sentence });
    });

    it('keeps native text that itself starts with an error name', async () => {
        const refusal = await refusalOf(new Error(`${PREFIX}Error: Error: the plugin said no`));

        expect(refusal).toMatchObject({ message: 'Error: the plugin said no' });
    });

    it('passes a rejection without the Electron prefix through as the same object', async () => {
        const rejection = new Error('Error: the plugin said no');

        await expect(refusalOf(rejection)).resolves.toBe(rejection);
    });
});
