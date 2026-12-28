import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopWindowControls, isDesktopRuntime } from '#/utils/desktopBridge';
import { isWindowHidden, setDesktopWindowHidden } from '#/utils/DOM/windowVisibility';

import { observeDesktopWindowVisibility } from '../windowVisibility';

vi.mock('#/utils/desktopBridge', () => ({
    desktopWindowControls: vi.fn(),
    isDesktopRuntime: vi.fn(),
}));

describe('observeDesktopWindowVisibility', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setDesktopWindowHidden(false);
    });

    afterEach(() => {
        setDesktopWindowHidden(false);
    });

    const controls = () => ({
        listenHidden: vi.fn<(listener: (hidden: boolean) => void) => () => void>(),
        isHidden: vi.fn<() => Promise<boolean>>(),
    });

    it('reports the current window state and later transitions into the shared answer', async () => {
        const fake = controls();
        let listener: ((hidden: boolean) => void) | undefined;
        const unlisten = vi.fn();
        fake.listenHidden.mockImplementation((report) => {
            listener = report;
            return unlisten;
        });
        fake.isHidden.mockResolvedValue(false);
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopWindowControls).mockReturnValue(fake as unknown as ReturnType<typeof desktopWindowControls>);

        const stop = observeDesktopWindowVisibility();

        expect(isWindowHidden()).toBe(true);
        await vi.waitFor(() => expect(isWindowHidden()).toBe(false));
        listener?.(true);
        expect(isWindowHidden()).toBe(true);
        listener?.(false);
        expect(isWindowHidden()).toBe(false);

        stop();
        expect(unlisten).toHaveBeenCalledTimes(1);
        listener?.(true);
        expect(isWindowHidden()).toBe(false);
    });

    it('prefers a transition that arrives before the current state settles', async () => {
        const fake = controls();
        let listener: ((hidden: boolean) => void) | undefined;
        let resolveHidden: (hidden: boolean) => void = () => {};
        fake.listenHidden.mockImplementation((report) => {
            listener = report;
            return () => {};
        });
        fake.isHidden.mockReturnValue(
            new Promise<boolean>((resolve) => {
                resolveHidden = resolve;
            })
        );
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopWindowControls).mockReturnValue(fake as unknown as ReturnType<typeof desktopWindowControls>);

        const stop = observeDesktopWindowVisibility();

        listener?.(true);
        resolveHidden(false);
        await Promise.resolve();
        expect(isWindowHidden()).toBe(true);

        stop();
    });

    it('holds the shared answer hidden until the current state settles', async () => {
        const fake = controls();
        let resolveHidden: (hidden: boolean) => void = () => {};
        fake.listenHidden.mockReturnValue(() => {});
        fake.isHidden.mockReturnValue(
            new Promise<boolean>((resolve) => {
                resolveHidden = resolve;
            })
        );
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopWindowControls).mockReturnValue(fake as unknown as ReturnType<typeof desktopWindowControls>);

        const stop = observeDesktopWindowVisibility();

        expect(isWindowHidden()).toBe(true);
        resolveHidden(false);
        await vi.waitFor(() => expect(isWindowHidden()).toBe(false));

        stop();
    });

    it('does nothing in a browser, where the page owns its visibility', () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        const stop = observeDesktopWindowVisibility();

        expect(desktopWindowControls).not.toHaveBeenCalled();
        expect(isWindowHidden()).toBe(false);
        expect(() => stop()).not.toThrow();
    });
});
