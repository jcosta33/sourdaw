import { type ReactElement, useRef } from 'react';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultWorkspaceState, workspaceStore } from '../../../../stores/workspaceStore';
import { useBottomDockResize } from '../../../hooks/useBottomDockResize';
import { useWorkspaceState } from '../../../hooks/useWorkspaceState';
import { BottomDock, VirtualKeyboardDock } from '../BottomDock';

vi.mock('../../VirtualKeyboard', () => ({ VirtualKeyboard: () => null }));

vi.mock('#/modules/TimelineEditor/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/TimelineEditor/presentations/views')>()),
    ClipView: () => null,
}));

vi.mock('#/modules/MixerConsole/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MixerConsole/presentations/views')>()),
    MixerPanel: () => null,
    MixerDockActions: () => <button type="button">Mixer options</button>,
}));

const Docks = ({ tab = 'editor' }: { tab?: 'editor' | 'mixer' }): ReactElement => {
    const workspaceState = useWorkspaceState();
    const separatorRef = useRef<HTMLDivElement>(null);
    const columnRef = useRef<HTMLDivElement>(null);
    const keyboardSeparatorRef = useRef<HTMLDivElement>(null);
    const bottomDock = useBottomDockResize('editor', workspaceState, 0, {
        columnRef,
        mixerSeparatorRef: separatorRef,
        keyboardSeparatorRef,
    });
    const bottomTabs = {
        activeBottomTab: tab,
        visibleBottomTabs: [{ id: tab, label: 'Tab' }],
        setBottomTab: () => undefined,
        requestedAgentRun: null,
        reviewAgentRun: () => undefined,
    };
    return (
        <>
            <BottomDock
                workspaceState={workspaceState}
                bottomTabs={bottomTabs}
                bottomDock={bottomDock}
                separatorRef={separatorRef}
            />
            <VirtualKeyboardDock workspaceState={workspaceState} separatorRef={keyboardSeparatorRef} />
        </>
    );
};

const KeyboardDock = (): ReactElement => {
    const workspaceState = useWorkspaceState();
    const separatorRef = useRef<HTMLDivElement>(null);
    return <VirtualKeyboardDock workspaceState={workspaceState} separatorRef={separatorRef} />;
};

const renderDocks = (virtualKeyboardHeight = 128) => {
    workspaceStore.set({
        ...defaultWorkspaceState,
        mixerOpen: true,
        editorHeight: 360,
        virtualKeyboardOpen: true,
        virtualKeyboardHeight,
    });
    return render(<Docks />);
};

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    workspaceStore.set(defaultWorkspaceState);
});

describe('bottom dock tab row', () => {
    it.each([
        { tab: 'mixer', shown: true },
        { tab: 'editor', shown: false },
    ] as const)('carries the mixer controls only on the Mixer tab: $tab', ({ tab, shown }) => {
        workspaceStore.set({ ...defaultWorkspaceState, mixerOpen: true });

        render(<Docks tab={tab} />);

        expect(screen.queryByRole('button', { name: 'Mixer options' }) !== null).toBe(shown);
    });
});

describe('bottom dock resize handles', () => {
    it('draws the dock and keyboard handles as 6px gaps that show their edges only under the pointer or focus', () => {
        renderDocks();

        for (const name of ['Resize editor panel', 'Resize virtual keyboard']) {
            const handle = screen.getByRole('separator', { name });
            expect(handle).toHaveClass('h-[6px]', 'bg-transparent', 'border-transparent', 'after:bg-transparent');
            expect(handle).toHaveClass('hover:bg-surface-raised', 'hover:after:bg-border-soft');
            expect(handle).toHaveClass('focus-visible:ring-1', 'focus-visible:after:bg-border-soft');
            expect(handle).toHaveClass('hover:border-border-hairline', 'focus-visible:border-border-hairline');
            expect(handle).not.toHaveClass('h-[5px]', 'bg-surface-tray', 'border-border-hairline');
        }
    });

    it.each([
        { name: 'Resize editor panel', stored: 'editorHeight', height: 370 },
        { name: 'Resize virtual keyboard', stored: 'virtualKeyboardHeight', height: 138 },
    ] as const)('grows the panel from the keyboard: $name', ({ name, stored, height }) => {
        renderDocks();

        fireEvent.keyDown(screen.getByRole('separator', { name }), { key: 'ArrowUp' });

        expect(workspaceStore.value?.[stored]).toBe(height);
    });
});

describe('virtual keyboard resize value', () => {
    it('exposes initial virtual keyboard resize bounds and value', () => {
        renderDocks();

        const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
        expect(handle).toHaveAttribute('aria-valuenow', '128');
        expect(handle).toHaveAttribute('aria-valuemin', '80');
        expect(handle).toHaveAttribute('aria-valuemax', '400');
    });

    it('updates stored height and aria-valuenow on ArrowUp and ArrowDown while keeping bounds', () => {
        renderDocks();

        const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
        fireEvent.keyDown(handle, { key: 'ArrowUp' });

        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(138);
        expect(handle).toHaveAttribute('aria-valuenow', '138');
        expect(handle).toHaveAttribute('aria-valuemin', '80');
        expect(handle).toHaveAttribute('aria-valuemax', '400');

        fireEvent.keyDown(handle, { key: 'ArrowDown' });

        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(128);
        expect(handle).toHaveAttribute('aria-valuenow', '128');
        expect(handle).toHaveAttribute('aria-valuemin', '80');
        expect(handle).toHaveAttribute('aria-valuemax', '400');
    });

    it('preserves fractional store height on pointer drag while rounding aria-valuenow', () => {
        renderDocks();

        const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
        fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 0, clientY: 200 });
        fireEvent.pointerMove(document, { pointerId: 1, clientX: 0, clientY: 156.6 });
        fireEvent.pointerUp(document, { pointerId: 1 });

        expect(workspaceStore.value?.virtualKeyboardHeight).toBeCloseTo(171.4, 5);
        expect(handle).toHaveAttribute('aria-valuenow', '171');
        expect(handle).toHaveAttribute('aria-valuemin', '80');
        expect(handle).toHaveAttribute('aria-valuemax', '400');
    });

    it('jumps to minimum and maximum bounds on Home and End', () => {
        renderDocks();

        const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
        fireEvent.keyDown(handle, { key: 'Home' });

        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(80);
        expect(handle).toHaveAttribute('aria-valuenow', '80');

        fireEvent.keyDown(handle, { key: 'End' });

        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(400);
        expect(handle).toHaveAttribute('aria-valuenow', '400');
    });

    it.each([
        { stored: 50, valueNow: '80', key: 'ArrowUp', nextHeight: 90, nextValueNow: '90' },
        { stored: 500, valueNow: '400', key: 'ArrowDown', nextHeight: 390, nextValueNow: '390' },
    ])(
        'clamps out-of-bounds stored height $stored to $valueNow and resizes from the clamped height',
        ({ stored, valueNow, key, nextHeight, nextValueNow }) => {
            renderDocks(stored);

            const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
            expect(handle).toHaveAttribute('aria-valuenow', valueNow);
            expect(screen.getByTestId('virtual-keyboard-dock')).toHaveStyle({ height: `${valueNow}px` });

            fireEvent.keyDown(handle, { key });

            expect(workspaceStore.value?.virtualKeyboardHeight).toBe(nextHeight);
            expect(handle).toHaveAttribute('aria-valuenow', nextValueNow);
        }
    );

    it.each([
        { initial: 80, key: 'ArrowDown', expected: 80, valueNow: '80' },
        { initial: 400, key: 'ArrowUp', expected: 400, valueNow: '400' },
    ])(
        'clamps keyboard resize steps at minimum and maximum bounds: $initial $key',
        ({ initial, key, expected, valueNow }) => {
            renderDocks(initial);

            const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
            fireEvent.keyDown(handle, { key });

            expect(workspaceStore.value?.virtualKeyboardHeight).toBe(expected);
            expect(handle).toHaveAttribute('aria-valuenow', valueNow);
        }
    );

    it('tracks rendered height via ResizeObserver, clamps it, and sets Home directly from the bound while squeezed', () => {
        let dockHeight = 80;
        const originalGetClientRects = Element.prototype.getClientRects;
        const originalGetBoundingClientRect = Element.prototype.getBoundingClientRect;
        vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
            if (this.getAttribute('data-testid') !== 'virtual-keyboard-dock') {
                return originalGetClientRects.call(this);
            }
            const rects = [new DOMRect(0, 0, 800, dockHeight)];
            return Object.assign(rects, { item: (index: number) => rects[index] ?? null });
        });
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            if (this.getAttribute('data-testid') !== 'virtual-keyboard-dock') {
                return originalGetBoundingClientRect.call(this);
            }
            return new DOMRect(0, 0, 800, dockHeight);
        });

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

        workspaceStore.set({
            ...defaultWorkspaceState,
            virtualKeyboardOpen: true,
            virtualKeyboardHeight: 128,
        });
        const { unmount } = render(<KeyboardDock />);

        const handle = screen.getByRole('separator', { name: 'Resize virtual keyboard' });
        expect(observe).toHaveBeenCalledWith(screen.getByTestId('virtual-keyboard-dock'), { box: 'border-box' });
        expect(handle).toHaveAttribute('aria-valuenow', '80');

        fireEvent.keyDown(handle, { key: 'End' });
        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(400);

        dockHeight = 96.6;
        act(() => notifyResize());
        expect(handle).toHaveAttribute('aria-valuenow', '97');

        fireEvent.keyDown(handle, { key: 'Home' });
        expect(workspaceStore.value?.virtualKeyboardHeight).toBe(80);

        dockHeight = 40;
        act(() => notifyResize());
        expect(handle).toHaveAttribute('aria-valuenow', '80');

        dockHeight = 450;
        act(() => notifyResize());
        expect(handle).toHaveAttribute('aria-valuenow', '400');

        unmount();
        expect(disconnect).toHaveBeenCalledOnce();
    });
});
