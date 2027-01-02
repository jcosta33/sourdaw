import { type ComponentProps } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { shortcutStore } from '#/modules/CommandInterface/stores';

import { PanelToggles } from '../PanelToggles';

const mocks = vi.hoisted(() => ({
    toggleTrackList: vi.fn(),
    toggleSidebar: vi.fn(),
    toggleInspector: vi.fn(),
    toggleDualView: vi.fn(),
    toggleMixer: vi.fn(),
    toggleVirtualKeyboard: vi.fn(),
    toggleChatPanel: vi.fn(),
    toggleAiPanel: vi.fn(),
    checkForAppUpdate: vi.fn(async () => ({ status: 'up-to-date', currentVersion: '0.1.0' })),
    openDiagnosticReportDialog: vi.fn(),
    openPreferencesDialog: vi.fn(),
    openBrowserMacrosTab: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(),
}));

// The menu's offset does not reach the DOM, so the drawn menu carries it.
vi.mock('#/components/ui/dropdown-menu', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/components/ui/dropdown-menu')>();
    const DropdownMenuContent = (props: ComponentProps<typeof actual.DropdownMenuContent>) => (
        <actual.DropdownMenuContent data-asked-offset={props.sideOffset} {...props} />
    );

    return { ...actual, DropdownMenuContent };
});

vi.mock('#/modules/AiGeneration/useCases', () => ({
    toggleAiPanel: mocks.toggleAiPanel,
}));

vi.mock('#/modules/WorkspaceShell/useCases/appUpdate/checkForAppUpdate', () => ({
    checkForAppUpdate: mocks.checkForAppUpdate,
}));
vi.mock('#/modules/WorkspaceShell/useCases/dialogs/openDiagnosticReportDialog', () => ({
    openDiagnosticReportDialog: mocks.openDiagnosticReportDialog,
}));
vi.mock('#/modules/WorkspaceShell/useCases/dialogs/openPreferencesDialog', () => ({
    openPreferencesDialog: mocks.openPreferencesDialog,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/openBrowserMacrosTab', () => ({
    openBrowserMacrosTab: mocks.openBrowserMacrosTab,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleChatPanel', () => ({
    toggleChatPanel: mocks.toggleChatPanel,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleDualView', () => ({
    toggleDualView: mocks.toggleDualView,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleInspector', () => ({
    toggleInspector: mocks.toggleInspector,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleMixer', () => ({
    toggleMixer: mocks.toggleMixer,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleSidebar', () => ({
    toggleSidebar: mocks.toggleSidebar,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleTrackList', () => ({
    toggleTrackList: mocks.toggleTrackList,
}));
vi.mock('#/modules/WorkspaceShell/useCases/togglePanel/panelToggles/toggleVirtualKeyboard', () => ({
    toggleVirtualKeyboard: mocks.toggleVirtualKeyboard,
}));

const allClosed = {
    sidebarOpen: false,
    inspectorOpen: false,
    mixerOpen: false,
    chatPanelOpen: false,
    trackListOpen: false,
    virtualKeyboardOpen: false,
    dualViewOpen: false,
};

const renderToggles = (props: Partial<Parameters<typeof PanelToggles>[0]> = {}) =>
    render(
        <TooltipProvider delayDuration={0}>
            <PanelToggles {...allClosed} {...props} />
        </TooltipProvider>
    );

const openViewMenu = () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'View' }), { key: 'Enter' });
    return within(screen.getByRole('menu', { name: 'View' }));
};

const PANEL_KEYS = [
    { name: 'Toggle browser', label: 'Browser', useCase: mocks.toggleSidebar, open: { sidebarOpen: true } },
    { name: 'Mixer: toggle bottom dock', label: 'Mixer', useCase: mocks.toggleMixer, open: { mixerOpen: true } },
    { name: 'Toggle inspector', label: 'Inspector', useCase: mocks.toggleInspector, open: { inspectorOpen: true } },
    {
        name: 'Agent: toggle AI chat panel',
        label: 'Agent',
        useCase: mocks.toggleChatPanel,
        open: { chatPanelOpen: true },
    },
];

const VIEW_TICKS = [
    { entry: 'Track List', useCase: mocks.toggleTrackList, open: { trackListOpen: true } },
    { entry: 'Session beside Arrangement', useCase: mocks.toggleDualView, open: { dualViewOpen: true } },
    { entry: 'Virtual Keyboard', useCase: mocks.toggleVirtualKeyboard, open: { virtualKeyboardOpen: true } },
];

describe('PanelToggles', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(useStore).mockImplementation((_store, defaultValue) => defaultValue);
    });

    afterEach(() => {
        delete (window as { sourdaw?: unknown }).sourdaw;
        const state = shortcutStore.value;
        if (state !== null) {
            shortcutStore.set({ ...state, customMappings: {} });
        }
    });

    it.each(PANEL_KEYS)('draws $label as a key that reaches its use case', ({ name, label, useCase }) => {
        renderToggles();
        const key = screen.getByRole('button', { name });

        fireEvent.click(key);

        expect(key).toHaveTextContent(label);
        expect(key).toHaveAttribute('aria-pressed', 'false');
        expect(useCase).toHaveBeenCalledOnce();
    });

    it.each(PANEL_KEYS)('presses the $label key while its panel is open', ({ name, open }) => {
        renderToggles(open);

        expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps the tour anchors on the Mixer and Inspector keys', () => {
        renderToggles();

        expect(screen.getByTestId('toggle-bottom-dock')).toHaveAttribute('data-onboarding', 'mixer-button');
        expect(screen.getByTestId('toggle-inspector')).toHaveAttribute('data-onboarding', 'inspector-button');
        expect(screen.getByRole('button', { name: 'View' })).toHaveAttribute('data-onboarding', 'view-menu');
    });

    it('opens the View menu 4px under the project bar, which its 26px key stops 6px short of', () => {
        renderToggles();

        openViewMenu();

        expect(screen.getByRole('menu', { name: 'View' })).toHaveAttribute('data-asked-offset', '10');
    });

    it('lists the View menu entries in the drawn order', () => {
        renderToggles();

        openViewMenu();
        const items = screen.getByRole('menu', { name: 'View' }).querySelectorAll('[role^="menuitem"]');

        expect(Array.from(items).map((item) => item.textContent)).toEqual([
            'Track List⌘ T',
            'Session beside Arrangement',
            'Virtual Keyboard⌘ ⇧ K',
            'Generate…',
            'Macros…',
            'Preferences…⌘ ,',
            'Save Diagnostic Report…',
        ]);
    });

    it.each(VIEW_TICKS)('reaches the use case behind $entry from the View menu', ({ entry, useCase }) => {
        renderToggles();

        const item = openViewMenu().getByRole('menuitemcheckbox', { name: new RegExp(`^${entry}`, 'u') });
        expect(item).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(item);

        expect(useCase).toHaveBeenCalledOnce();
    });

    it('does not advertise Link while native integration is unsupported', () => {
        renderToggles();

        const menu = openViewMenu();

        expect(screen.queryByTestId('toggle-ableton-link')).not.toBeInTheDocument();
        expect(menu.queryByRole('menuitemcheckbox', { name: /Link/u })).not.toBeInTheDocument();
    });

    it.each(VIEW_TICKS)('ticks $entry while it is shown', ({ entry, open }) => {
        renderToggles(open);

        const item = openViewMenu().getByRole('menuitemcheckbox', { name: new RegExp(`^${entry}`, 'u') });

        expect(item).toHaveAttribute('aria-checked', 'true');
    });

    it.each([
        { role: 'menuitemcheckbox', entry: 'Generate…', useCase: mocks.toggleAiPanel },
        { role: 'menuitem', entry: 'Macros…', useCase: mocks.openBrowserMacrosTab },
        { role: 'menuitem', entry: 'Preferences…⌘ ,', useCase: mocks.openPreferencesDialog },
        { role: 'menuitem', entry: 'Save Diagnostic Report…', useCase: mocks.openDiagnosticReportDialog },
    ])('reaches the use case behind $entry', ({ role, entry, useCase }) => {
        renderToggles();

        fireEvent.click(openViewMenu().getByRole(role, { name: entry }));

        expect(useCase).toHaveBeenCalledOnce();
    });

    it('moves the four keys into the top of the View menu where the bar has no room', () => {
        renderToggles({ keysInMenu: true, mixerOpen: true });
        const viewKey = screen.getByRole('button', { name: 'View' });

        expect(screen.queryByTestId('toggle-browser')).not.toBeInTheDocument();
        expect(viewKey).toHaveAttribute('data-onboarding', 'view-menu view-menu-keys mixer-button inspector-button');

        const ticks = openViewMenu().getAllByRole('menuitemcheckbox');

        expect(ticks.slice(0, 4).map((item) => item.getAttribute('data-testid'))).toEqual([
            'toggle-browser',
            'toggle-bottom-dock',
            'toggle-inspector',
            'toggle-chat',
        ]);
        expect(ticks[1]).toHaveAttribute('aria-checked', 'true');
    });

    it.each(PANEL_KEYS)('ticks only $label in the View menu while its panel alone is open', ({ label, open }) => {
        renderToggles({ keysInMenu: true, ...open });

        const menu = openViewMenu();

        for (const panel of PANEL_KEYS) {
            const tick = menu.getByRole('menuitemcheckbox', { name: new RegExp(`^${panel.label}`, 'u') });
            expect(tick).toHaveAttribute('aria-checked', String(panel.label === label));
        }
    });

    it.each(PANEL_KEYS)('reaches the use case behind $label from the View menu', ({ label, useCase }) => {
        renderToggles({ keysInMenu: true });

        fireEvent.click(openViewMenu().getByRole('menuitemcheckbox', { name: new RegExp(`^${label}`, 'u') }));

        expect(useCase).toHaveBeenCalledOnce();
    });

    it('writes the shortcut the user has bound, not the default one', () => {
        const state = shortcutStore.value;
        if (state !== null) {
            shortcutStore.set({ ...state, customMappings: { 'workspace.toggleTrackList': ['mod+shift+l'] } });
        }
        renderToggles();

        const item = openViewMenu().getByTestId('toggle-track-list');

        expect(item).toHaveTextContent('⌘ ⇧ L');
    });

    it('writes no brackets on a key with no shortcut bound', () => {
        const state = shortcutStore.value;
        if (state !== null) {
            shortcutStore.set({ ...state, customMappings: { 'workspace.toggleSidebar': [] } });
        }

        renderToggles();

        const keys = screen.getByRole('group', { name: 'Panel toggles' });
        expect(keys).toHaveTextContent('Toggle Browser');
        expect(keys).not.toHaveTextContent('()');
    });

    it('offers Check for Updates… on desktop and triggers a manual update check', () => {
        (window as { sourdaw?: unknown }).sourdaw = {};
        renderToggles();

        const item = openViewMenu().getByRole('menuitem', { name: 'Check for Updates…' });
        fireEvent.click(item);

        expect(mocks.checkForAppUpdate).toHaveBeenCalledWith({ manual: true });
    });
});
