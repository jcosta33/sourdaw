import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LONG_PRESS_MS, LONG_PRESS_TOLERANCE_PX, useLongPress } from '../useLongPress';

const press = (pointerType = 'touch', pointerId = 1, clientX = 100) => ({
    pointerType,
    pointerId,
    clientX,
    clientY: 50,
});

const onWindow = (type: string, pointerId: number, clientX = 100): void => {
    window.dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY: 50 }));
};

describe('useLongPress', () => {
    const onLongPress = vi.fn();

    beforeEach(() => {
        vi.useFakeTimers();
        onLongPress.mockClear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it.each(['touch', 'pen'])('fires for %s at the delay, not before', (pointerType) => {
        const { result } = renderHook(() => useLongPress());

        result.current.start(press(pointerType), onLongPress);
        vi.advanceTimersByTime(LONG_PRESS_MS - 1);
        expect(onLongPress).not.toHaveBeenCalled();
        expect(result.current.isWaiting()).toBe(true);
        vi.advanceTimersByTime(1);

        expect(onLongPress).toHaveBeenCalledExactlyOnceWith({ clientX: 100, clientY: 50 });
        expect(result.current.hasFired()).toBe(true);
        // The release leaves the phase, so emulated mouse events can still be told apart.
        onWindow('pointerup', 1);
        expect(result.current.hasFired()).toBe(true);
    });

    it('holds through movement up to the tolerance and gives up past it', () => {
        const { result } = renderHook(() => useLongPress());

        result.current.start(press(), onLongPress);
        onWindow('pointermove', 1, 100 + LONG_PRESS_TOLERANCE_PX);
        expect(result.current.isWaiting()).toBe(true);
        onWindow('pointermove', 1, 101 + LONG_PRESS_TOLERANCE_PX);
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
        expect(result.current.isWaiting()).toBe(false);
    });

    it.each([
        { end: 'release', fire: () => onWindow('pointerup', 1) },
        { end: 'pointercancel', fire: () => onWindow('pointercancel', 1) },
        { end: 'window blur', fire: () => window.dispatchEvent(new Event('blur')) },
    ])('is called off by $end', ({ fire }) => {
        const { result } = renderHook(() => useLongPress());

        result.current.start(press(), onLongPress);
        fire();
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
        expect(result.current.isWaiting()).toBe(false);
    });

    it('clears its timer and listeners when unmounted', () => {
        const removed = vi.spyOn(window, 'removeEventListener');
        const { result, unmount } = renderHook(() => useLongPress());
        result.current.start(press(), onLongPress);

        unmount();
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
        expect(removed.mock.calls.map(([type]) => type)).toEqual(
            expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'blur'])
        );
    });

    it('ignores a mouse', () => {
        const { result } = renderHook(() => useLongPress());

        result.current.start(press('mouse'), onLongPress);
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).not.toHaveBeenCalled();
        expect(result.current.isWaiting()).toBe(false);
    });

    it('ignores a second pointer while the first is held', () => {
        const { result } = renderHook(() => useLongPress());
        const second = vi.fn();

        result.current.start(press(), onLongPress);
        result.current.start(press('touch', 2, 300), second);
        onWindow('pointermove', 2, 400);
        onWindow('pointerup', 2);
        vi.advanceTimersByTime(LONG_PRESS_MS);

        expect(onLongPress).toHaveBeenCalledExactlyOnceWith({ clientX: 100, clientY: 50 });
        expect(second).not.toHaveBeenCalled();
    });
});
