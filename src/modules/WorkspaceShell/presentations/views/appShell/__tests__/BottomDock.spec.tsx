import { type ReactElement, useRef } from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

const renderDocks = (): void => {
    workspaceStore.set({
        ...defaultWorkspaceState,
        mixerOpen: true,
        editorHeight: 360,
        virtualKeyboardOpen: true,
        virtualKeyboardHeight: 128,
    });
    render(<Docks />);
};

afterEach(() => {
    cleanup();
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
