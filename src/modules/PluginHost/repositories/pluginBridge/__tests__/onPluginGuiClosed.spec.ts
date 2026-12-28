import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopListen, isDesktopRuntime } from '#/utils/desktopBridge';

import { onPluginGuiClosed } from '../onPluginGuiClosed';
import { type PluginGuiClosed } from '../types';

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
    desktopListen: vi.fn(),
}));

/** Subscribe and hand back the raw push the native shell would make. */
async function subscribed(): Promise<{
    push: (payload: unknown) => void;
    received: PluginGuiClosed[];
}> {
    const received: PluginGuiClosed[] = [];
    let push: (payload: unknown) => void = () => {};
    vi.mocked(desktopListen).mockImplementation((_event, handler: (payload: unknown) => void) => {
        push = handler;
        return Promise.resolve(() => {});
    });

    await onPluginGuiClosed((closed) => received.push(closed));

    return { push: (payload) => push(payload), received };
}

describe('onPluginGuiClosed', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
    });

    it('subscribes to the wire name the native host emits', async () => {
        await subscribed();

        expect(desktopListen).toHaveBeenCalledWith('plugin-gui-closed', expect.any(Function));
    });

    it('hands the handler a close that names its instance and window', async () => {
        const { push, received } = await subscribed();
        const closed = { instance_id: 'inst-1', window_label: 'window-1' };

        push({ payload: closed });

        expect(received).toEqual([closed]);
    });

    /// A report without the window it ended cannot be matched to an opening;
    /// admitting one would record a close the use case cannot attribute.
    it.each([
        ['a missing window label', { instance_id: 'inst-1' }],
        ['a numeric window label', { instance_id: 'inst-1', window_label: 7 }],
        ['a missing instance id', { window_label: 'window-1' }],
        ['a numeric instance id', { instance_id: 7, window_label: 'window-1' }],
        ['a null payload', null],
        ['a non-object payload', 'inst-1'],
    ])('drops %s', async (_name, payload) => {
        const { push, received } = await subscribed();

        push({ payload });
        // The same subscription is live: a valid push right after still arrives,
        // so the empty list above is the validator's drop and not a dead listener.
        push({ payload: { instance_id: 'live', window_label: 'window-live' } });

        expect(received).toEqual([{ instance_id: 'live', window_label: 'window-live' }]);
    });

    it('subscribes to nothing outside the desktop runtime', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        const unlisten = await onPluginGuiClosed(() => {});

        expect(desktopListen).not.toHaveBeenCalled();
        expect(unlisten).toBeTypeOf('function');
    });
});
