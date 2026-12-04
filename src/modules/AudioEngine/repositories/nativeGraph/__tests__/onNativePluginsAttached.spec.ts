import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { desktopListen, isDesktopRuntime } from '#/utils/desktopBridge';

import { onNativePluginsAttached } from '../onNativePluginsAttached';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn() },
}));

vi.mock('#/utils/desktopBridge', () => ({
    desktopListen: vi.fn(),
    isDesktopRuntime: vi.fn(),
}));

/** The bridge's own envelope, which nests the native payload under `payload`. */
function deliver(payload: unknown): void {
    const listener = vi.mocked(desktopListen).mock.calls[0]?.[1];
    if (!listener) {
        throw new Error('no listener was registered');
    }
    listener({ event: 'plugins-attached', payload });
}

describe('onNativePluginsAttached', () => {
    beforeEach(() => {
        vi.mocked(desktopListen).mockReset();
        vi.mocked(logger.warn).mockReset();
        vi.mocked(desktopListen).mockResolvedValue(() => {});
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
    });

    it('listens on the wire name the native host emits', async () => {
        await onNativePluginsAttached(() => {});

        expect(vi.mocked(desktopListen).mock.calls[0]?.[0]).toBe('plugins-attached');
    });

    it('hands the handler the attached instances the payload names', async () => {
        const handler = vi.fn();
        await onNativePluginsAttached(handler);

        deliver({ instance_ids: ['inst-a', 'inst-b'] });

        expect(handler).toHaveBeenCalledExactlyOnceWith([{ instanceId: 'inst-a' }, { instanceId: 'inst-b' }]);
    });

    // One payload per case, so a payload whose mapping would throw once the
    // check is gone cannot hide another payload's call to the handler.
    it.each([
        ['more instances than a session hosts', { instance_ids: Array.from({ length: 129 }, (_, i) => `inst-${i}`) }],
        ['a list under another name', { instanceIds: ['inst-a'] }],
        ['a list that is not an array', { instance_ids: 'inst-a' }],
        ['a payload that is not an object', 'inst-a'],
        ['no payload at all', null],
    ])('drops a payload with %s', async (_case, payload) => {
        const handler = vi.fn();
        await onNativePluginsAttached(handler);

        deliver(payload);

        expect(handler).not.toHaveBeenCalled();
    });

    // A malformed id costs only its own slot: the valid siblings left the native
    // dormant map with it, so no later batch reports them.
    it.each([
        ['all valid', ['a', 'b'], ['a', 'b']],
        ['one empty', ['a', '', 'b'], ['a', 'b']],
        ['one over-long', ['a', 'x'.repeat(257)], ['a']],
        ['exactly the length bound', ['x'.repeat(256)], ['x'.repeat(256)]],
        ['a duplicate, first occurrence wins', ['a', 'b', 'a'], ['a', 'b']],
        ['entries that are not strings', ['a', 7, null], ['a']],
        ['order kept around skipped ids', ['c', '', 'a', 'x'.repeat(257), 'b'], ['c', 'a', 'b']],
    ])('hands over only the valid ids of a list with %s', async (_case, instanceIds, expected) => {
        const handler = vi.fn();
        await onNativePluginsAttached(handler);

        deliver({ instance_ids: instanceIds });

        expect(handler).toHaveBeenCalledExactlyOnceWith(expected.map((instanceId) => ({ instanceId })));
    });

    it('does not call the handler when no id is valid', async () => {
        const handler = vi.fn();
        await onNativePluginsAttached(handler);

        deliver({ instance_ids: ['', 'x'.repeat(257)] });

        expect(handler).not.toHaveBeenCalled();
    });

    it('warns once with the count of ids it skipped and not their contents', async () => {
        await onNativePluginsAttached(vi.fn());

        deliver({ instance_ids: ['a', '', 'secret-'.repeat(60), 'a'] });

        expect(logger.warn).toHaveBeenCalledTimes(1);
        const message = String(vi.mocked(logger.warn).mock.calls[0]?.[0]);
        expect(message).toContain('3');
        expect(message).not.toContain('secret-');
    });

    it('does not warn when every id is delivered', async () => {
        await onNativePluginsAttached(vi.fn());

        deliver({ instance_ids: ['a', 'b'] });

        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('hands over a payload at the session ceiling with ids at the length bound', async () => {
        const handler = vi.fn();
        await onNativePluginsAttached(handler);
        const instanceIds = Array.from({ length: 128 }, (_, i) => `${i}`.padStart(256, 'x'));

        deliver({ instance_ids: instanceIds });

        expect(handler).toHaveBeenCalledExactlyOnceWith(instanceIds.map((instanceId) => ({ instanceId })));
    });

    it('subscribes to nothing without a desktop runtime', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        await onNativePluginsAttached(() => {});

        expect(desktopListen).not.toHaveBeenCalled();
    });
});
