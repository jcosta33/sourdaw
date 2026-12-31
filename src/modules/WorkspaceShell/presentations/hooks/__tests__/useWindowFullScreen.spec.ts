import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import { useWindowFullScreen } from '../useWindowFullScreen';

const controls = vi.hoisted(() => ({
    windowControlsOverlay: true,
    isFullScreen: vi.fn<() => Promise<boolean>>(),
    listenFullScreen: vi.fn<(callback: (fullScreen: boolean) => void) => () => void>(),
}));

vi.mock('../../../useCases/windowChrome', () => ({
    windowChromeControls: () => controls,
}));

describe('useWindowFullScreen', () => {
    let report: (fullScreen: boolean) => void = () => {};
    let answer: (fullScreen: boolean) => void = () => {};
    let fail: (error: Error) => void = () => {};

    beforeEach(() => {
        controls.listenFullScreen.mockImplementation((callback) => {
            report = callback;
            return () => {};
        });
        controls.isFullScreen.mockReturnValue(
            new Promise<boolean>((resolve, reject) => {
                answer = resolve;
                fail = reject;
            })
        );
    });

    it('keeps a transition that arrives before the query answers', async () => {
        const { result } = renderHook(() => useWindowFullScreen());

        act(() => report(true));
        await act(async () => answer(false));

        expect(result.current).toBe(true);
    });

    it('warns about a failed query and keeps what the last transition reported', async () => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const error = new Error('no window');
        const { result } = renderHook(() => useWindowFullScreen());

        act(() => report(true));
        await act(async () => fail(error));

        expect(warn).toHaveBeenCalledWith('Could not read whether the desktop window is full screen:', error);
        expect(result.current).toBe(true);
        warn.mockRestore();
    });
});
