import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { defaultWorkspaceState, workspaceStore } from '../../../stores/workspaceStore';
import { useBottomDockResize } from '../useBottomDockResize';
import { useWorkspaceState } from '../useWorkspaceState';

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    workspaceStore.set(defaultWorkspaceState);
});

it('fits Mixer to both panels, keeps the preference at saturation, and resizes from allocation', () => {
    workspaceStore.set({
        ...defaultWorkspaceState,
        mixerOpen: true,
        mixerHeight: 236,
        virtualKeyboardOpen: true,
        virtualKeyboardHeight: 126,
    });

    const column = document.createElement('div');
    const mixerSeparator = document.createElement('div');
    const keyboardSeparator = document.createElement('div');
    const columnRect = new DOMRect(0, 0, 800, 497.75);
    const rects = [columnRect];
    vi.spyOn(column, 'getClientRects').mockReturnValue(
        Object.assign(rects, { item: (index: number) => rects[index] ?? null })
    );
    const columnBounds = vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(columnRect);
    vi.spyOn(mixerSeparator, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 7));
    vi.spyOn(keyboardSeparator, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 11));

    const notifyResize = vi.fn<() => void>();
    const disconnect = vi.fn();
    const observe = vi.fn<ResizeObserver['observe']>();
    vi.stubGlobal(
        'ResizeObserver',
        class implements ResizeObserver {
            observe = observe;
            unobserve = vi.fn();
            disconnect = disconnect;

            constructor(callback: ResizeObserverCallback) {
                notifyResize.mockImplementation(() => callback([], this));
            }
        }
    );
    const elements = {
        columnRef: { current: column },
        mixerSeparatorRef: { current: mixerSeparator },
        keyboardSeparatorRef: { current: keyboardSeparator },
    };
    const { result, unmount } = renderHook(() => useBottomDockResize('mixer', useWorkspaceState(), 203, elements));

    expect(result.current.style).toEqual({ height: 150, minHeight: 120 });
    expect(result.current.separatorProps).toMatchObject({
        'aria-valuemin': 120,
        'aria-valuemax': 150,
        'aria-valuenow': 150,
    });
    expect(observe).toHaveBeenCalledWith(keyboardSeparator, { box: 'border-box' });

    act(() => result.current.separatorProps.onResize(10));
    expect(workspaceStore.value?.mixerHeight).toBe(236);
    expect(result.current.separatorProps).toMatchObject({ 'aria-valuenow': 150 });

    act(() => result.current.separatorProps.onResize(-10));
    expect(workspaceStore.value?.mixerHeight).toBe(140);
    expect(result.current.separatorProps).toMatchObject({ 'aria-valuenow': 140 });
    expect(result.current.style.height).toBe(140);

    columnBounds.mockReturnValue(new DOMRect(0, 0, 800, 465));
    act(() => notifyResize());
    expect(result.current.separatorProps).toMatchObject({ 'aria-valuemax': 120, 'aria-valuenow': 120 });
    expect(result.current.style.height).toBe(120);
    expect(workspaceStore.value?.mixerHeight).toBe(140);

    columnBounds.mockReturnValue(columnRect);
    act(() => notifyResize());
    expect(result.current.separatorProps).toMatchObject({ 'aria-valuenow': 140 });

    act(() => result.current.separatorProps.onResize(-100));
    expect(workspaceStore.value?.mixerHeight).toBe(120);
    expect(result.current.separatorProps).toMatchObject({ 'aria-valuenow': 120 });
    unmount();
    expect(disconnect).toHaveBeenCalledOnce();
});
