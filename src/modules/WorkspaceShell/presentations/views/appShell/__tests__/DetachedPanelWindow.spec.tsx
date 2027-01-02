import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePortalContainer } from '#/components/ui/portalContainer';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { hasOpenModalSurface } from '#/modules/CommandInterface/useCases';
import { defaultProjectStoreState, projectLoadFailureStore, projectStore } from '#/modules/Project/stores';

import { getFocusedAppActiveElement } from '../../../helpers/detachedWindowRegistry';
import { DetachedPanelWindow } from '../DetachedPanelWindow';

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn().mockResolvedValue(undefined),
    executeUserUndo: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
    executeUserUndo: commandMocks.executeUserUndo,
}));

class MockChildWindow extends EventTarget {
    readonly document: Document;
    readonly window: MockChildWindow = this;
    closed = false;
    readonly close = vi.fn<() => void>(() => {
        this.closed = true;
    });

    constructor(title = 'Detached') {
        super();
        this.document = document.implementation.createHTMLDocument(title);
        Object.defineProperty(this.document, 'defaultView', { value: window, configurable: true });
    }
}

function createMockChildWindow(title = 'Detached'): MockChildWindow {
    return new MockChildWindow(title);
}

describe('DetachedPanelWindow', () => {
    const originalOpen = window.open;
    let previousRootClass = '';

    beforeEach(() => {
        commandMocks.executeUserAppAction.mockClear();
        commandMocks.executeUserUndo.mockClear();
        previousRootClass = document.documentElement.className;
        projectLoadFailureStore.set(null);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            loading: false,
            initialized: true,
        });
        registerHandlerMap({
            togglePlayback: {
                undoable: false,
                execute: () => undefined,
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
    });

    afterEach(() => {
        cleanup();
        Reflect.set(window, 'open', originalOpen);
        document.documentElement.className = previousRootClass;
        clearHandlerRegistry();
        projectStore.set(structuredClone(defaultProjectStoreState));
        projectLoadFailureStore.set(null);
        vi.restoreAllMocks();
    });

    it('opens the named popup window, syncs styles, and portals children with a redock button', () => {
        document.documentElement.className = 'dark';
        const childWin = createMockChildWindow();
        const openMock = vi.fn(() => childWin);
        Reflect.set(window, 'open', openMock);
        const onRedock = vi.fn<() => void>();

        const { unmount } = render(
            <DetachedPanelWindow panelId="mixer" title="Sourdaw — Mixer" onRedock={onRedock}>
                <div data-testid="detached-mixer-content">Mixer Body</div>
            </DetachedPanelWindow>
        );

        expect(openMock).toHaveBeenCalledWith('about:blank', 'sourdaw-panel:mixer', 'popup=yes');
        expect(childWin.document.title).toBe('Sourdaw — Mixer');
        expect(childWin.document.documentElement.className).toBe('dark');

        const childBody = within(childWin.document.body);
        expect(childBody.getByTestId('detached-mixer-content')).toHaveTextContent('Mixer Body');
        expect(childBody.getByTestId('redock-panel-mixer')).toHaveTextContent('Return to Main Window');

        unmount();
        expect(childWin.close).toHaveBeenCalledTimes(1);
    });

    it('calls onRedock when clicking Return to Main Window and closes the child window on unmount', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );
        const onRedock = vi.fn<() => void>();

        const { unmount } = render(
            <DetachedPanelWindow panelId="mixer" title="Sourdaw — Mixer" onRedock={onRedock}>
                <div>Mixer Body</div>
            </DetachedPanelWindow>
        );

        const redockButton = within(childWin.document.body).getByTestId('redock-panel-mixer');
        fireEvent.click(redockButton);

        expect(onRedock).toHaveBeenCalledTimes(1);

        unmount();
        expect(childWin.close).toHaveBeenCalledTimes(1);
        expect(onRedock).toHaveBeenCalledTimes(1);
    });

    it('calls onRedock once when the OS child window closes via beforeunload and unload', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );
        const onRedock = vi.fn<() => void>();

        render(
            <DetachedPanelWindow panelId="editor" title="Sourdaw — Editor" onRedock={onRedock}>
                <div>Editor Body</div>
            </DetachedPanelWindow>
        );

        childWin.dispatchEvent(new Event('beforeunload'));
        childWin.dispatchEvent(new Event('unload'));

        expect(onRedock).toHaveBeenCalledTimes(1);
    });

    it('routes global keyboard shortcuts (Space and Cmd+Z) dispatched inside the child window', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );

        render(
            <DetachedPanelWindow panelId="mixer" title="Sourdaw — Mixer" onRedock={vi.fn<() => void>()}>
                <div>Mixer Body</div>
            </DetachedPanelWindow>
        );

        childWin.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({ type: 'togglePlayback' });

        childWin.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', metaKey: true, bubbles: true }));
        expect(commandMocks.executeUserUndo).toHaveBeenCalledTimes(1);
    });

    it('calls onRedock gracefully without throwing when window.open is blocked and returns null', async () => {
        Reflect.set(
            window,
            'open',
            vi.fn(() => null)
        );
        const onRedock = vi.fn<() => void>();

        expect(() =>
            render(
                <DetachedPanelWindow panelId="device" title="Sourdaw — Gluten" onRedock={onRedock}>
                    <div>Device Body</div>
                </DetachedPanelWindow>
            )
        ).not.toThrow();

        await vi.waitFor(() => {
            expect(onRedock).toHaveBeenCalledTimes(1);
        });
    });

    it('provides PortalContainerProvider targeting the child window document', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );
        let observedOwnerDoc: Document | null = null;
        function PortalProbe() {
            const container = usePortalContainer();
            observedOwnerDoc = container?.ownerDocument ?? null;
            return <div data-testid="portal-probe">{container?.getAttribute('data-detached-portal-root')}</div>;
        }

        render(
            <DetachedPanelWindow panelId="mixer" title="Sourdaw — Mixer" onRedock={vi.fn<() => void>()}>
                <PortalProbe />
            </DetachedPanelWindow>
        );

        expect(observedOwnerDoc).toBe(childWin.document);
        expect(within(childWin.document.body).getByTestId('portal-probe')).toHaveTextContent('mixer');
    });

    it('resolves getFocusedAppActiveElement from the focused detached child window', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );
        const childButton = childWin.document.createElement('button');
        childWin.document.hasFocus = () => true;
        Object.defineProperty(childWin.document, 'activeElement', {
            configurable: true,
            value: childButton,
        });

        const { unmount } = render(
            <DetachedPanelWindow panelId="editor" title="Sourdaw — Editor" onRedock={vi.fn<() => void>()}>
                <div>Editor Body</div>
            </DetachedPanelWindow>
        );

        expect(getFocusedAppActiveElement()).toBe(childButton);

        unmount();
        expect(getFocusedAppActiveElement()).toBe(document.activeElement);
    });

    it('detects an open modal surface inside a detached child window via hasOpenModalSurface', () => {
        const childWin = createMockChildWindow();
        Reflect.set(
            window,
            'open',
            vi.fn(() => childWin)
        );

        expect(hasOpenModalSurface()).toBe(false);

        render(
            <DetachedPanelWindow panelId="device" title="Sourdaw — Gluten" onRedock={vi.fn<() => void>()}>
                <div role="dialog" aria-label="Preset list">
                    Preset Dialog
                </div>
            </DetachedPanelWindow>
        );

        expect(hasOpenModalSurface()).toBe(true);
        const dialog = within(childWin.document.body).getByRole('dialog', { name: 'Preset list' });
        expect(hasOpenModalSurface(dialog)).toBe(false);
    });
});
