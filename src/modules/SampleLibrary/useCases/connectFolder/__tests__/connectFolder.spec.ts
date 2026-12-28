import { describe, it, expect, vi, beforeEach } from 'vitest';

import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const pickNativeSampleFolder = vi.hoisted(() => vi.fn<() => Promise<string | null>>());

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: vi.fn(),
}));

vi.mock('../../../repositories/pickNativeSampleFolder', () => ({
    pickNativeSampleFolder,
}));

vi.mock('../../../stores/libraryStore', () => ({
    libraryStore: { value: { roots: [] } },
    addLibraryRoot: vi.fn(),
    addSamples: vi.fn(),
    updateLibraryRootStatus: vi.fn(),
    setScanProgress: vi.fn(),
}));

vi.mock('../scanBrowserDirectory', () => ({ scanBrowserDirectory: vi.fn() }));
vi.mock('../scanNativeDirectory', () => ({ scanNativeDirectory: vi.fn() }));

import { addLibraryRoot } from '../../../stores/libraryStore';
import { connectFolder } from '../connectFolder';
import { scanBrowserDirectory } from '../scanBrowserDirectory';

describe('connectFolder', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pickNativeSampleFolder.mockReset();
        vi.mocked(isDesktopRuntime).mockReturnValue(false);
    });

    it('returns null in the browser when the directory-picker API is unavailable', async () => {
        // jsdom does not implement showDirectoryPicker; the browser path bails out.
        delete (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker;

        const result = await connectFolder();

        expect(result).toBeNull();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(addLibraryRoot).not.toHaveBeenCalled();
        expect(scanBrowserDirectory).not.toHaveBeenCalled();
    });

    it('returns null when the user cancels the directory picker', async () => {
        (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker = vi
            .fn()
            .mockRejectedValue(new DOMException('aborted', 'AbortError'));

        const result = await connectFolder();

        expect(result).toBeNull();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(addLibraryRoot).not.toHaveBeenCalled();
        expect(scanBrowserDirectory).not.toHaveBeenCalled();
    });

    it('launches the picker synchronously with its window receiver and connects its accepted handle', async () => {
        const handle = { name: 'My Samples' };
        const picker = vi.fn(function (this: Window, options: { mode: string }) {
            expect(this).toBe(window);
            expect(options).toEqual({ mode: 'read' });
            return Promise.resolve(handle);
        });
        Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, writable: true, value: picker });

        const pending = connectFolder();
        expect(picker).toHaveBeenCalledTimes(1);
        const id = await pending;

        expect(id).toMatch(/^lib-/);
        expect(addLibraryRoot).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                id,
                name: handle.name,
                rootRef: handle.name,
                handle,
                provider: 'browser',
                status: 'scanning',
            })
        );
        expect(scanBrowserDirectory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, handle }));
    });

    it('does not connect or scan when browser permission is denied', async () => {
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            writable: true,
            value: vi.fn().mockRejectedValue(new DOMException('denied', 'SecurityError')),
        });
        await expect(connectFolder()).resolves.toBeNull();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/access/i), 'error');
        expect(addLibraryRoot).not.toHaveBeenCalled();
        expect(scanBrowserDirectory).not.toHaveBeenCalled();
    });

    it('should derive a stable folder basename from a native Windows path', async () => {
        const selected_path = String.raw`C:\Users\jose\Samples`;
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        pickNativeSampleFolder.mockResolvedValue(selected_path);

        const result = await connectFolder();

        expect(result).toMatch(/^lib-/);
        expect(pickNativeSampleFolder).toHaveBeenCalledTimes(1);
        expect(vi.mocked(addLibraryRoot)).toHaveBeenCalledWith(
            expect.objectContaining({
                name: 'Samples',
                provider: 'desktop',
                rootRef: selected_path,
                settings: { recursive: true },
                status: 'scanning',
            })
        );
    });

    it('reports native picker errors without creating a root', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        pickNativeSampleFolder.mockRejectedValue(new Error('unavailable'));
        await expect(connectFolder()).resolves.toBeNull();
        expect(notifyUser).toHaveBeenCalledWith(expect.stringMatching(/folder picker/i), 'error');
        expect(addLibraryRoot).not.toHaveBeenCalled();
    });

    it('should return null when the native directory picker is cancelled', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        pickNativeSampleFolder.mockResolvedValue(null);

        const result = await connectFolder();

        expect(result).toBeNull();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(vi.mocked(addLibraryRoot)).not.toHaveBeenCalled();
    });
});
