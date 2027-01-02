import { act, render, screen, fireEvent, waitFor, within, type RenderResult } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TrackDevicesSection } from '../TrackDevicesSection';

import type { Track, Device } from '../../../../models/TrackViewTypes';

type TestPlatformPlugin = {
    id: string;
    name: string;
    category: 'effect' | 'utility' | 'analyzer';
};

type TestPluginDescriptor = {
    name: string;
    category: 'instrument' | 'effect' | 'analyzer' | 'utility';
    hasCustomUI?: boolean;
} | null;

type TestPluginScanViewState = {
    scannedPlugins: Array<{
        id: string;
        name: string;
        format: string;
        descriptor_id?: string;
        has_custom_ui?: boolean;
        capability_metadata_reason?: string;
    }>;
};

type TestPluginGuiState = {
    byInstanceId: Record<string, { isOpen: boolean; error?: string }>;
};

type TestActivationState = {
    byInstanceId: Record<string, { status: 'loading' | 'active' | 'error'; message?: string }>;
};

// Mock external dependencies
const mockBypassDevice = vi.fn<(deviceId: string, bypassed: boolean) => void>();
const mockRemoveDevice = vi.fn<(deviceId: string) => void>();
const mockAddDevice = vi.fn<(trackId: string, pluginName: string) => void>();
const mockExecuteAddDeviceAction = vi.fn<(trackId: string, deviceType: string) => void>();
const mockExecuteRemoveDeviceAction = vi.fn<(deviceId: string) => void>();
const mockRemovalStatus = vi.fn<() => 'applied' | 'not-applied'>(() => 'applied');
const mockCompileReorderDevicesAction = vi.fn();
const mockProjectTrackToLiveStrip =
    vi.fn<(input: { trackId: string; activateDormantExternalPlugins: boolean }) => void>();
const mockGetPlatformPlugins = vi.fn<() => TestPlatformPlugin[]>(() => []);
const mockGetPluginById = vi.fn<(id: string) => TestPluginDescriptor>(() => null);
const mockGetPlatformCapabilities = vi.hoisted(() => vi.fn(() => ({ hasNativePlugins: false })));
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        bypassDevice: (deviceId: string, bypassed: boolean): void => {
            mockBypassDevice(deviceId, bypassed);
        },
        removeDevice: (deviceId: string): void => {
            mockRemoveDevice(deviceId);
        },
        addDevice: (trackId: string, pluginName: string): void => {
            mockAddDevice(trackId, pluginName);
        },
        executeAddDeviceAction: (trackId: string, deviceType: string): Promise<unknown> => {
            mockExecuteAddDeviceAction(trackId, deviceType);
            return Promise.resolve({ status: 'applied', deviceId: 'device-added' });
        },
        executeRemoveDeviceAction: (deviceId: string): Promise<unknown> => {
            mockExecuteRemoveDeviceAction(deviceId);
            return Promise.resolve({ status: mockRemovalStatus() });
        },
        compileReorderDevicesAction: (trackId: string, deviceId: string, targetDeviceId: string): unknown =>
            mockCompileReorderDevicesAction(trackId, deviceId, targetDeviceId),
        projectTrackToLiveStrip: (input: { trackId: string; activateDormantExternalPlugins: boolean }): void => {
            mockProjectTrackToLiveStrip(input);
        },
        getPlatformPlugins: () => mockGetPlatformPlugins(),
        getPluginById: (id: string) => mockGetPluginById(id),
    };
});

const mockExecuteUserAppAction = vi.fn<(action: unknown) => void>();

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: (action: unknown): void => {
        mockExecuteUserAppAction(action);
    },
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
}));

const mockOpenPluginGui = vi.fn<(instanceId: string) => Promise<void>>();
const mockClosePluginGui = vi.fn<(instanceId: string) => Promise<void>>();
const mockHasRestoreFailure = vi.fn<(instanceId: string) => boolean>(() => false);
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        ...actual,
        openPluginGui: (instanceId: string): Promise<void> => mockOpenPluginGui(instanceId),
        closePluginGui: (instanceId: string): Promise<void> => mockClosePluginGui(instanceId),
        hasUnresolvedExternalPluginRestoreFailure: (instanceId: string): boolean => mockHasRestoreFailure(instanceId),
    };
});

const mockReadStateChunk = vi.fn<(file: File) => Promise<string>>();
vi.mock('../../../helpers/externalPluginStateFile', () => ({
    readExternalPluginStateChunk: (file: File): Promise<string> => mockReadStateChunk(file),
}));

const mockShowDevicePanelForType = vi.fn<(deviceType: string, deviceId: string) => void>();
vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    showDevicePanelForType: (deviceType: string, deviceId: string): void => {
        mockShowDevicePanelForType(deviceType, deviceId);
    },
}));

const mockStores = vi.hoisted(() => ({ scan: {}, activation: {}, gui: {}, failure: {} }));
const mockScanState = vi.fn<() => TestPluginScanViewState>(() => ({
    scannedPlugins: [],
}));
const mockActivationState = vi.fn<() => TestActivationState>(() => ({ byInstanceId: {} }));
const mockGuiState = vi.fn<() => TestPluginGuiState>(() => ({ byInstanceId: {} }));
const mockFailureState = vi.fn<() => { version: number }>(() => ({ version: 0 }));
vi.mock('#/infra/store/useStore', () => ({
    useStore: (store: unknown): unknown => {
        if (store === mockStores.activation) {
            return mockActivationState();
        }
        if (store === mockStores.gui) {
            return mockGuiState();
        }
        if (store === mockStores.failure) {
            return mockFailureState();
        }
        return mockScanState();
    },
}));

vi.mock('#/modules/PluginHost/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/stores')>();
    return {
        ...actual,
        pluginScanStore: mockStores.scan,
        defaultPluginScanState: { scannedPlugins: [] },
        externalPluginActivationStore: mockStores.activation,
        defaultExternalPluginActivationState: { byInstanceId: {} },
        pluginGuiStore: mockStores.gui,
        defaultPluginGuiState: { byInstanceId: {} },
        externalPluginRestoreFailureStore: mockStores.failure,
        defaultExternalPluginRestoreFailureState: { version: 0 },
    };
});

vi.mock('#/utils/platformCapabilities', () => ({
    getPlatformCapabilities: () => mockGetPlatformCapabilities(),
    DISABLED_REASONS: { nativePlugins: 'Desktop app required' },
}));

vi.mock('#/components/daw/DawMenuParts', () => ({
    DawMenuButton: ({ children, ...props }: React.ComponentProps<'button'>) => (
        <button type="button" {...props}>
            {children}
        </button>
    ),
    DawMenuSectionLabel: ({ children }: { children: React.ReactNode }) => (
        <div data-testid="menu-label">{children}</div>
    ),
    DawMenuDisabledRow: ({ icon, children }: { icon?: React.ReactNode; children: React.ReactNode }) => (
        <div data-testid="menu-disabled-row">
            {icon}
            {children}
        </div>
    ),
    DawMenuSeparator: () => <hr data-testid="menu-separator" />,
}));

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-testid="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

describe('TrackDevicesSection', () => {
    const mockOnSelectDevice = vi.fn();

    const mockDevices: Device[] = [
        { id: 'device-1', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
        { id: 'device-2', name: 'EQ', type: 'builtin-eq', bypassed: true, parameterValues: {} },
    ];

    const mockTrack: Track = {
        id: 'track-1',
        name: 'Test Track',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: mockDevices,
        midiFx: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 100,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockGetPlatformPlugins.mockReturnValue([]);
        mockGetPluginById.mockReturnValue(null);
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: false });
        mockScanState.mockReturnValue({ scannedPlugins: [] });
        mockActivationState.mockReturnValue({ byInstanceId: {} });
        mockGuiState.mockReturnValue({ byInstanceId: {} });
        mockFailureState.mockReturnValue({ version: 0 });
        mockHasRestoreFailure.mockReturnValue(false);
        mockReadStateChunk.mockReset();
    });

    it('should render without crashing', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.getByText('Devices')).toBeInTheDocument();
    });

    it('should show blocked state when no devices exist', () => {
        const trackNoDevices = { ...mockTrack, devices: [] };
        render(<TrackDevicesSection track={trackNoDevices} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.getByText(/Nothing in the oven yet/i)).toBeInTheDocument();
    });

    it('should render all devices', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.getByText('Compressor')).toBeInTheDocument();
        expect(screen.getByText('EQ')).toBeInTheDocument();
    });

    it('should call onSelectDevice when device is clicked', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const head = screen.getByRole('button', { name: 'Open Compressor' });
        fireEvent.click(head);
        expect(mockOnSelectDevice).toHaveBeenCalledWith('device-1', true);
    });

    it('keeps every card control a tab stop and never one button inside another', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const card = screen.getByTestId('device-card-device-1');
        const controls = within(card).getAllByRole('button');

        expect(controls.map((control) => control.getAttribute('aria-label'))).toEqual([
            'Bypass Compressor',
            'Open Compressor',
            'Remove Compressor',
        ]);
        // The card takes focus from script only, never from Tab.
        expect(card).toHaveAttribute('tabindex', '-1');
        for (const control of controls) {
            expect(control).not.toHaveAttribute('tabindex', '-1');
            expect(control.querySelector('button')).toBeNull();
        }
    });

    it('removes a device from the menu a right-click opens on its card', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        fireEvent.contextMenu(screen.getByTestId('device-card-device-1'));
        const menu = screen.getByRole('menu', { name: 'Compressor actions' });
        expect(within(menu).queryByRole('menuitem', { name: /editor/ })).not.toBeInTheDocument();
        fireEvent.click(within(menu).getByRole('menuitem', { name: 'Remove' }));

        expect(mockExecuteRemoveDeviceAction).toHaveBeenCalledExactlyOnceWith('device-1');
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        { key: 'ContextMenu', shiftKey: false },
        { key: 'F10', shiftKey: true },
    ])('opens the card menu from the $key key and returns focus on Escape', (press) => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const head = screen.getByRole('button', { name: 'Open Compressor' });
        head.focus();

        fireEvent.keyDown(head, press);
        expect(screen.getByRole('menuitem', { name: 'Remove' })).toHaveFocus();
        fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Remove' }), { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(head).toHaveFocus();
    });

    it('opens and closes the editor from the card menu', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({ scannedPlugins: [{ id: 'path-hash', name: 'Menu CLAP', format: 'clap' }] });
        mockActivationState.mockReturnValue({ byInstanceId: { 'menu-instance': { status: 'active' } } });
        const rack = () => (
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'menu-instance', 'Menu CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        const { rerender } = render(rack());

        fireEvent.contextMenu(screen.getByTestId('device-card-external-slot'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Open editor' }));
        expect(mockOpenPluginGui).toHaveBeenCalledExactlyOnceWith('menu-instance');

        mockGuiState.mockReturnValue({ byInstanceId: { 'menu-instance': { isOpen: true } } });
        rerender(rack());
        fireEvent.contextMenu(screen.getByTestId('device-card-external-slot'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Close editor' }));
        expect(mockClosePluginGui).toHaveBeenCalledExactlyOnceWith('menu-instance');
    });

    it('opens a custom device editor without pointer metadata for a detail-less activation', () => {
        mockGetPluginById.mockReturnValue({ name: 'Dynamics', category: 'effect', hasCustomUI: true });
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        fireEvent.click(screen.getByText('Compressor'), { detail: 0 });

        expect(mockShowDevicePanelForType).toHaveBeenCalledExactlyOnceWith('builtin-compressor', 'device-1');
        expect(mockOnSelectDevice).not.toHaveBeenCalled();
    });

    it('should render bypass button for each device', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const bypassButtons = screen.getAllByLabelText(/Enable|Bypass/i);
        expect(bypassButtons.length).toBe(2);
    });

    it('should render remove button for each device', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const removeButtons = screen.getAllByLabelText(/Remove/i);
        expect(removeButtons.length).toBe(2);
    });

    it('should dispatch the bypassDevice action when bypass button is clicked', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const bypassButton = screen.getByLabelText('Bypass Compressor');
        fireEvent.click(bypassButton);
        // Action boundary: the action is undoable; the raw use-case write
        // this replaced never entered history.
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'bypassDevice',
            payload: { deviceId: 'device-1', bypassed: true },
        });
    });

    it('consumes the removeDevice outcome when the remove button is clicked', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const removeButton = screen.getByLabelText('Remove Compressor');
        fireEvent.click(removeButton);
        expect(mockExecuteRemoveDeviceAction).toHaveBeenCalledWith('device-1');
        expect(mockExecuteUserAppAction).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'removeDevice' }));
    });

    it('routes a mixer device drop through the committed reorder action', () => {
        const action = { type: 'reorderDevices', payload: { trackId: 'track-1' } };
        mockCompileReorderDevicesAction.mockReturnValue(action);
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        const draggedCard = screen.getByTestId('device-card-device-1');
        const targetCard = screen.getByTestId('device-card-device-2');
        const dataTransfer = {
            effectAllowed: '',
            dropEffect: '',
            getData: vi.fn(() => 'device-1'),
            setData: vi.fn(),
        };

        fireEvent.dragStart(draggedCard, { dataTransfer });
        fireEvent.drop(targetCard, { dataTransfer });

        expect(mockCompileReorderDevicesAction).toHaveBeenCalledWith('track-1', 'device-1', 'device-2');
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith(action);
    });

    it('should add a platform device from the menu and close the menu', () => {
        mockGetPlatformPlugins.mockReturnValue([{ id: 'chorus', name: 'Chorus', category: 'effect' }]);

        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        fireEvent.pointerDown(screen.getByLabelText('Add device'), { button: 0, ctrlKey: false });

        const chorusMenuItem = screen.getByRole('menuitem', { name: 'Chorus' });

        fireEvent.click(chorusMenuItem);

        // The menu routes through the guarded dispatch door so the add is one
        // Automerge transaction (undoable), by plugin id — not the label — and
        // a committed-degraded runtime outcome cannot escape as an unhandled
        // rejection.
        expect(mockExecuteAddDeviceAction).toHaveBeenCalledWith('track-1', 'chorus');
        expect(mockAddDevice).not.toHaveBeenCalled();
        expect(screen.queryByRole('menuitem', { name: 'Chorus' })).not.toBeInTheDocument();
    });

    it('navigates the device menu with the keyboard and restores focus on Escape', async () => {
        mockGetPlatformPlugins.mockReturnValue([
            { id: 'chorus', name: 'Chorus', category: 'effect' },
            { id: 'gain', name: 'Gain', category: 'utility' },
        ]);

        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        const trigger = screen.getByRole('button', { name: 'Add device' });
        trigger.focus();
        fireEvent.keyDown(trigger, { key: 'ArrowDown' });

        const chorus = screen.getByRole('menuitem', { name: 'Chorus' });
        const gain = screen.getByRole('menuitem', { name: 'Gain' });
        await waitFor(() => expect(chorus).toHaveFocus());

        fireEvent.keyDown(chorus, { key: 'ArrowDown' });
        await waitFor(() => expect(gain).toHaveFocus());

        fireEvent.keyDown(gain, { key: 'Home' });
        await waitFor(() => expect(chorus).toHaveFocus());

        fireEvent.keyDown(chorus, { key: 'End' });
        await waitFor(() => expect(gain).toHaveFocus());

        fireEvent.keyDown(gain, { key: 'Escape' });
        await waitFor(() => expect(trigger).toHaveFocus());
        expect(screen.queryByRole('menu', { name: 'Add device' })).not.toBeInTheDocument();

        fireEvent.keyDown(trigger, { key: 'Enter' });
        const reopenedChorus = screen.getByRole('menuitem', { name: 'Chorus' });
        await waitFor(() => expect(reopenedChorus).toHaveFocus());
        fireEvent.keyDown(reopenedChorus, { key: 'Enter' });
        expect(mockExecuteAddDeviceAction).toHaveBeenCalledWith('track-1', 'chorus');
        await waitFor(() => expect(trigger).toHaveFocus());

        const bypass = screen.getByRole('button', { name: 'Bypass Compressor' });
        bypass.focus();
        fireEvent.keyDown(bypass, { key: 'ArrowDown' });
        expect(bypass).toHaveFocus();
        expect(screen.queryByRole('menu', { name: 'Add device' })).not.toBeInTheDocument();
    });

    it('draws the disabled desktop-only entry icon in the unavailable colour, not muted', () => {
        mockGetPlatformPlugins.mockReturnValue([]);
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: false });

        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        fireEvent.pointerDown(screen.getByLabelText('Add device'), { button: 0, ctrlKey: false });

        const row = screen.getByTestId('menu-disabled-row');
        expect(within(row).getByText('Desktop app required')).toHaveClass('text-text-secondary!');
        const icon = row.querySelector('svg');
        expect(icon).not.toHaveClass('text-muted-foreground');
        expect(icon).toHaveClass('text-label-unavailable');
    });

    it('offers only the plugin formats the host can load from stale scan state', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [
                { id: 'vst-1', name: 'Working VST', format: 'vst3' },
                { id: 'clap-1', name: 'Working CLAP', format: 'clap' },
                { id: 'au-1', name: 'Stale AU', format: 'au' },
            ],
        });

        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        fireEvent.pointerDown(screen.getByLabelText('Add device'), { button: 0, ctrlKey: false });

        // The menu tracks what the host can actually load, and VST3 became
        // loadable in #2869 — offering it is now correct, and hiding it was the
        // stale assertion.
        expect(screen.getByRole('menuitem', { name: /Working VST/ })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: /Stale AU/ })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('menuitem', { name: /Working CLAP/ }));
        expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
            type: 'loadExternalPlugin',
            payload: { pluginId: 'clap-1', trackId: 'track-1' },
        });
    });

    it('marks a persisted external plugin unavailable when it is absent from the supported scan', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'other-clap', name: 'Other CLAP', format: 'clap' }],
        });
        const trackWithMissingPlugin: Track = {
            ...mockTrack,
            devices: [
                {
                    id: 'legacy-vst-slot',
                    name: 'Legacy VST',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'missing-vst',
                    externalInstanceId: 'legacy-instance',
                },
            ],
        };
        mockActivationState.mockReturnValue({ byInstanceId: { 'legacy-instance': { status: 'active' } } });

        render(<TrackDevicesSection track={trackWithMissingPlugin} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByText('Unavailable')).toBeInTheDocument();
        const powerButton = screen.getByLabelText('Legacy VST unavailable');
        expect(powerButton).toBeDisabled();
        expect(powerButton).toHaveAttribute('aria-pressed', 'false');
        expect(screen.queryByLabelText('Open editor for Legacy VST')).not.toBeInTheDocument();
    });

    it('keeps a persisted CLAP slot available when it uses the stable descriptor id', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [
                {
                    id: 'path-hash',
                    descriptor_id: 'com.vendor.persisted-clap',
                    name: 'Persisted CLAP',
                    format: 'clap',
                },
            ],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'persisted-instance': { status: 'active' } },
        });
        const trackWithPersistedClap: Track = {
            ...mockTrack,
            devices: [
                {
                    id: 'persisted-clap-slot',
                    name: 'Persisted CLAP',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'com.vendor.persisted-clap',
                    externalInstanceId: 'persisted-instance',
                },
            ],
        };

        render(<TrackDevicesSection track={trackWithPersistedClap} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Bypass Persisted CLAP')).toBeEnabled();
        expect(screen.getByLabelText('Open editor for Persisted CLAP')).toBeInTheDocument();
    });

    it('keeps a slot available when its plugin moved and only its portable id finds it', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'new-path', descriptor_id: 'com.vendor.moved', name: 'Moved', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({ byInstanceId: { 'moved-instance': { status: 'active' } } });
        const trackWithMovedPlugin: Track = {
            ...mockTrack,
            devices: [
                {
                    id: 'moved-slot',
                    name: 'Moved CLAP',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'old-path',
                    externalPluginPortableId: 'clap:com.vendor.moved',
                    externalInstanceId: 'moved-instance',
                },
            ],
        };

        render(<TrackDevicesSection track={trackWithMovedPlugin} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Bypass Moved CLAP')).toBeEnabled();
    });

    it('surfaces activation failure and retries without changing project state', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Broken CLAP', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'broken-instance': { status: 'error', message: 'Native activation failed' } },
        });
        const trackWithFailedClap: Track = {
            ...mockTrack,
            devices: [
                {
                    id: 'broken-clap-slot',
                    name: 'Broken CLAP',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'path-hash',
                    externalInstanceId: 'broken-instance',
                },
            ],
        };

        render(<TrackDevicesSection track={trackWithFailedClap} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByText('Unavailable')).toBeInTheDocument();
        expect(screen.getByText('Native activation failed')).toBeVisible();
        expect(screen.getByTestId('device-card-broken-clap-slot')).toHaveAttribute('title', 'Native activation failed');
        expect(screen.getByLabelText('Retry Broken CLAP')).toHaveAccessibleDescription('Native activation failed');
        fireEvent.click(screen.getByLabelText('Retry Broken CLAP'));
        expect(mockProjectTrackToLiveStrip).toHaveBeenCalledWith({
            trackId: 'track-1',
            activateDormantExternalPlugins: true,
        });
        expect(mockExecuteUserAppAction).not.toHaveBeenCalled();
    });

    it('shows why a plugin that is not among the scanned ones did not load, in full', () => {
        const message =
            'Big Reverb (CLAP) is not among the scanned plugins. Its settings are kept in the project. ' +
            'Install it and scan plugin folders. Plugin com.vendor.reverb is not in the plugin registry.';
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'missing-instance': { status: 'error', message } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'missing-instance', 'Big Reverb')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByText('Unavailable')).toBeInTheDocument();
        expect(screen.getByText(message)).toBeVisible();
        expect(screen.getByTestId('device-card-external-slot')).toHaveAttribute('title', message);
        expect(screen.getByLabelText('Retry Big Reverb')).toHaveAccessibleDescription(message);
    });

    it('quiets a failed slot around its reason, not the reason', () => {
        const message = 'Big Reverb stopped responding';
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'missing-instance': { status: 'error', message } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'missing-instance', 'Big Reverb')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByText(message).closest('.text-choice-idle')).toBeNull();
        expect(screen.getByText(message)).toHaveClass('text-[var(--color-state-warning)]');
        expect(screen.getByText('Big Reverb')).toHaveClass('text-choice-idle');
        expect(screen.getByLabelText('Retry Big Reverb')).toBeEnabled();
    });

    it('shows only that a failed slot is unavailable when the failure recorded no reason', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockActivationState.mockReturnValue({ byInstanceId: { 'silent-instance': { status: 'error' } } });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'silent-instance', 'Silent CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByText('Unavailable')).toBeInTheDocument();
        expect(screen.queryByTestId('device-activation-message-external-slot')).not.toBeInTheDocument();
        expect(screen.getByTestId('device-card-external-slot')).not.toHaveAttribute('title');
        expect(screen.getByLabelText('Retry Silent CLAP')).not.toHaveAttribute('aria-describedby');
    });

    it('keeps an editor failure in the title of a failed slot, with the load reason still visible', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockGuiState.mockReturnValue({
            byInstanceId: { 'both-instance': { isOpen: false, error: 'Plugin GUI is already open' } },
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'both-instance': { status: 'error', message: 'Native activation failed' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'both-instance', 'Both CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByTestId('device-card-external-slot')).toHaveAttribute('title', 'Plugin GUI is already open');
        expect(screen.getByText('Native activation failed')).toBeVisible();
    });

    it('surfaces a degraded plugin that activated without a running native engine and keeps its editor control', () => {
        // Activation records the degradation on an 'active' entry, and the rack
        // discriminates on 'error' alone — so a plugin that loaded but
        // processes no audio used to render as a healthy one.
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Dormant CLAP', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: {
                'dormant-instance': {
                    status: 'active',
                    message: 'Loaded without a running native engine — this plugin processes no audio yet.',
                },
            },
        });
        const trackWithDormantClap: Track = {
            ...mockTrack,
            devices: [
                {
                    id: 'dormant-clap-slot',
                    name: 'Dormant CLAP',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'path-hash',
                    externalInstanceId: 'dormant-instance',
                },
            ],
        };

        render(<TrackDevicesSection track={trackWithDormantClap} onSelectDevice={mockOnSelectDevice} />);

        const card = screen.getByTestId('device-card-dormant-clap-slot');
        expect(card).toHaveAttribute(
            'title',
            'Loaded without a running native engine — this plugin processes no audio yet.'
        );
        // Still not 'unavailable': it loaded, and the retry path is for failures.
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Open editor for Dormant CLAP')).toBeInTheDocument();
    });

    it('shows the reason an out-of-service plugin is degraded on its slot, beside a failed editor open, and keeps the editor control', () => {
        const reason = 'Out of service: it refused to start processing.';
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Out CLAP', format: 'clap', has_custom_ui: true }],
        });
        mockGuiState.mockReturnValue({
            byInstanceId: { 'out-instance': { isOpen: false, error: 'Plugin GUI is already open' } },
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'out-instance': { status: 'active', message: reason } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'out-instance', 'Out CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByTestId('device-activation-message-external-slot')).toHaveTextContent(reason);
        expect(screen.getByTestId('device-activation-message-external-slot')).toHaveClass(
            'text-[length:var(--text-nano)]'
        );
        // The editor failure keeps the hover title; the reason is not hidden by it.
        expect(screen.getByTestId('device-card-external-slot')).toHaveAttribute('title', 'Plugin GUI is already open');
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Open editor for Out CLAP')).toBeEnabled();
    });

    it('shows no activation message on a healthy slot', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Plain CLAP', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'plain-instance': { status: 'active' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'plain-instance', 'Plain CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.queryByTestId('device-activation-message-external-slot')).not.toBeInTheDocument();
    });

    it('leaves a healthy device without a degradation tooltip', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.getByTestId('device-card-device-1')).not.toHaveAttribute('title');
    });

    const externalPluginTrack = (externalPluginId: string, externalInstanceId: string, name: string): Track => ({
        ...mockTrack,
        devices: [
            {
                id: 'external-slot',
                name,
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId,
                externalInstanceId,
            },
        ],
    });

    const renderFailedRestoreSlot = (pluginName: string): RenderResult => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: pluginName, format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'failing-instance': { status: 'error', message: 'the plugin rejected its chunk' } },
        });
        mockHasRestoreFailure.mockImplementation((instanceId) => instanceId === 'failing-instance');
        return render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'failing-instance', pluginName)}
                onSelectDevice={mockOnSelectDevice}
            />
        );
    };

    it('offers a state replacement control while the failed-restore marker stands', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Failing CLAP', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'failing-instance': { status: 'error', message: 'the plugin rejected its chunk' } },
        });
        mockHasRestoreFailure.mockImplementation((instanceId) => instanceId === 'failing-instance');
        const { container } = render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'failing-instance', 'Failing CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        const control = screen.getByLabelText('Replace saved state for Failing CLAP');
        expect(control).toBeInTheDocument();

        // Activating it opens the chunk file picker rather than dispatching
        // directly: the chunk comes from a user-chosen file.
        const input = container.querySelector('input[type="file"]');
        expect(input).not.toBeNull();
        const clickSpy = vi.spyOn(input as HTMLInputElement, 'click');
        fireEvent.click(control);
        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(mockExecuteUserAppAction).not.toHaveBeenCalled();
    });

    it('offers no state replacement control once authoritative state exists again', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Recovered CLAP', format: 'clap' }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'recovered-instance': { status: 'active' } },
        });
        mockHasRestoreFailure.mockReturnValue(false);

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'recovered-instance', 'Recovered CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.queryByLabelText('Replace saved state for Recovered CLAP')).not.toBeInTheDocument();
    });

    it('dispatches the replacement chunk for the failed slot from the chosen file', async () => {
        mockReadStateChunk.mockResolvedValue('Y2h1bms=');
        const { container } = renderFailedRestoreSlot('Failing CLAP');
        const input = container.querySelector('input[type="file"]');
        expect(input).not.toBeNull();

        fireEvent.click(screen.getByLabelText('Replace saved state for Failing CLAP'));
        fireEvent.change(input as HTMLInputElement, {
            target: { files: [new File(['chunk-bytes'], 'plugin-state.fxp')] },
        });

        await waitFor(() => {
            expect(mockExecuteUserAppAction).toHaveBeenCalledWith({
                type: 'setExternalPluginState',
                payload: { intent: 'replacement', deviceId: 'external-slot', stateChunk: 'Y2h1bms=' },
            });
        });
        expect(mockReadStateChunk).toHaveBeenCalledTimes(1);
        expect(mockReadStateChunk.mock.calls[0]?.[0]).toBeInstanceOf(File);
    });

    it('offers no editor control while the instance is still loading', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Massive X', format: 'vst3', has_custom_ui: true }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'loading-instance': { status: 'loading' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'loading-instance', 'Massive X')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.queryByLabelText('Open editor for Massive X')).not.toBeInTheDocument();
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Bypass Massive X')).toBeEnabled();
    });

    it('offers no editor control for an instance that was never activated', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Massive X', format: 'vst3', has_custom_ui: true }],
        });
        mockActivationState.mockReturnValue({ byInstanceId: {} });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'never-activated-instance', 'Massive X')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.queryByLabelText('Open editor for Massive X')).not.toBeInTheDocument();
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Bypass Massive X')).toBeEnabled();
    });

    it('offers no editor control for a plugin the scan reports has none', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Headless CLAP', format: 'clap', has_custom_ui: false }],
        });
        mockActivationState.mockReturnValue({ byInstanceId: { 'headless-instance': { status: 'active' } } });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'headless-instance', 'Headless CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.queryByLabelText(/editor for Headless CLAP/)).not.toBeInTheDocument();
        // Still a healthy device — it just has no editor of its own.
        expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
    });

    it('keeps the editor control when the scan never queried the capability', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [
                {
                    id: 'path-hash',
                    name: 'Unqueried CLAP',
                    format: 'clap',
                    has_custom_ui: false,
                    capability_metadata_reason: 'the scanner did not inspect this plugin',
                },
            ],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'unqueried-instance': { status: 'active' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'unqueried-instance', 'Unqueried CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByLabelText('Open editor for Unqueried CLAP')).toBeInTheDocument();
    });

    it('closes the editor from the control that opened it', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Open CLAP', format: 'clap', has_custom_ui: true }],
        });
        mockGuiState.mockReturnValue({ byInstanceId: { 'open-instance': { isOpen: true } } });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'open-instance': { status: 'active' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'open-instance', 'Open CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        const control = screen.getByLabelText('Close editor for Open CLAP');
        expect(control).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(control);

        expect(mockClosePluginGui).toHaveBeenCalledWith('open-instance');
        expect(mockOpenPluginGui).not.toHaveBeenCalled();
    });

    it('reads the editor as closed again once the OS ended its window', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Open CLAP', format: 'clap', has_custom_ui: true }],
        });
        mockGuiState.mockReturnValue({ byInstanceId: { 'open-instance': { isOpen: true } } });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'open-instance': { status: 'active' } },
        });
        const track = externalPluginTrack('path-hash', 'open-instance', 'Open CLAP');
        const { rerender } = render(<TrackDevicesSection track={track} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.getByLabelText('Close editor for Open CLAP')).toBeInTheDocument();

        // What the host reports when the window was closed from its title bar.
        mockGuiState.mockReturnValue({ byInstanceId: { 'open-instance': { isOpen: false } } });
        rerender(<TrackDevicesSection track={{ ...track }} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByLabelText('Open editor for Open CLAP')).toBeInTheDocument();
        fireEvent.click(screen.getByLabelText('Open editor for Open CLAP'));
        expect(mockOpenPluginGui).toHaveBeenCalledWith('open-instance');
        expect(mockClosePluginGui).not.toHaveBeenCalled();
    });

    it('surfaces the host refusal on the slot whose editor failed to open', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Refusing CLAP', format: 'clap', has_custom_ui: true }],
        });
        mockGuiState.mockReturnValue({
            byInstanceId: { 'refusing-instance': { isOpen: false, error: 'Plugin GUI is already open' } },
        });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'refusing-instance': { status: 'active' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'refusing-instance', 'Refusing CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(screen.getByTestId('device-card-external-slot')).toHaveAttribute('title', 'Plugin GUI is already open');
    });

    it('draws a bypassed device with its lamp out and its name quiet', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByLabelText('Bypass Compressor').firstElementChild).toHaveClass('daw-led');
        expect(screen.getByLabelText('Bypass Compressor').firstElementChild).not.toHaveClass('border-choice-edge');
        expect(screen.getByText('Compressor')).not.toHaveClass('text-choice-idle');
        expect(screen.getByLabelText('Enable EQ').firstElementChild).not.toHaveClass('daw-led');
        expect(screen.getByLabelText('Enable EQ').firstElementChild).toHaveClass('border', 'border-choice-edge');
        expect(screen.getByText('EQ')).toHaveClass('text-choice-idle');
    });

    it('names each card with its device type, or the category where the device carries that name', () => {
        mockGetPluginById.mockImplementation((id) => ({
            name: id === 'builtin-eq' ? 'Parametric EQ' : 'Compressor',
            category: 'effect',
        }));
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        const compressor = within(screen.getByTestId('device-card-device-1'));
        expect(compressor.getByText('Effect')).toBeInTheDocument();
        expect(compressor.getByRole('button', { name: 'Open Compressor' })).toHaveAccessibleDescription('Effect');
        expect(compressor.getAllByText('Compressor')).toHaveLength(1);
        expect(within(screen.getByTestId('device-card-device-2')).getByText('Parametric EQ')).toBeInTheDocument();
    });

    it('names an external plugin card with its scanned format', () => {
        mockScanState.mockReturnValue({ scannedPlugins: [{ id: 'path-hash', name: 'Format CLAP', format: 'clap' }] });
        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'format-instance', 'Format CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(within(screen.getByTestId('device-card-external-slot')).getByText('CLAP')).toBeInTheDocument();
    });

    // A panel takes what holds focus as it opens for its opener, and focuses that again on closing.
    it.each([
        { by: 'the pointer', detail: 1, keepsFocus: false },
        { by: 'the keyboard', detail: 0, keepsFocus: true },
    ])('gives a panel opened by $by the right element to hand focus back to', ({ detail, keepsFocus }) => {
        mockGetPluginById.mockReturnValue({ name: 'Dynamics', category: 'effect', hasCustomUI: true });
        const focusedAtOpening: Array<Element | null> = [];
        mockShowDevicePanelForType.mockImplementationOnce(() => {
            focusedAtOpening.push(document.activeElement);
        });
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const head = screen.getByRole('button', { name: 'Open Compressor' });
        head.focus();

        fireEvent.click(head, { detail });

        const card = screen.getByTestId('device-card-device-1');
        expect(focusedAtOpening).toHaveLength(1);
        expect(focusedAtOpening[0]).toBe(keepsFocus ? head : card);
    });

    // A drag ends in no click, and a focused key moved by the reorder is focused again from script.
    it('takes focus onto the card when a drag begins with the name key focused', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const card = screen.getByTestId('device-card-device-1');
        screen.getByRole('button', { name: 'Open Compressor' }).focus();

        fireEvent.dragStart(card, { dataTransfer: { effectAllowed: '', setData: vi.fn() } });

        expect(card).toHaveFocus();
    });

    it('does not restore the first opener when a pointer replaces an open panel', () => {
        mockGetPluginById.mockReturnValue({ name: 'Dynamics', category: 'effect', hasCustomUI: true });
        const panel = document.body.appendChild(document.createElement('div'));
        panel.tabIndex = -1;
        const openers: Array<Element | null> = [];
        // Stands for the floating panel: one being replaced focuses its opener again if focus is inside it
        // or nowhere, and the next one then records what holds focus.
        const openPanel = (): void => {
            const replaced = openers.at(-1);
            const fellToPanel = panel.contains(document.activeElement) || document.activeElement === document.body;
            if (replaced instanceof HTMLElement && fellToPanel) {
                replaced.focus();
            }
            openers.push(document.activeElement);
            panel.focus();
        };
        mockShowDevicePanelForType.mockImplementationOnce(openPanel).mockImplementationOnce(openPanel);
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
        const first = screen.getByRole('button', { name: 'Open Compressor' });
        first.focus();
        fireEvent.click(first, { detail: 0 });
        const second = screen.getByRole('button', { name: 'Open EQ' });
        second.focus();

        fireEvent.click(second, { detail: 1 });

        expect(openers).toHaveLength(2);
        expect(openers[1]).toBe(screen.getByTestId('device-card-device-2'));
        panel.remove();
    });

    it.each(['Open Compressor', 'Bypass Compressor'])(
        'returns focus to the card, not %s, once a menu the pointer opened closes',
        (keyName) => {
            render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);
            const key = screen.getByRole('button', { name: keyName });
            key.focus();

            fireEvent.contextMenu(key);
            fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Remove' }), { key: 'Escape' });

            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
            expect(screen.getByTestId('device-card-device-1')).toHaveFocus();
        }
    );

    const rackWith = (devices: Device[]) => (
        <TrackDevicesSection track={{ ...mockTrack, devices }} onSelectDevice={mockOnSelectDevice} />
    );

    it.each([
        { removed: 'Compressor', before: mockDevices, after: mockDevices.slice(1), next: 'Open EQ' },
        { removed: 'EQ', before: mockDevices, after: mockDevices.slice(0, 1), next: 'Open Compressor' },
        { removed: 'Compressor', before: mockDevices.slice(0, 1), after: [], next: 'Add device' },
    ])('moves focus to $next after $removed is removed by keyboard', ({ removed, before, after, next }) => {
        const { rerender } = render(rackWith(before));
        const remove = screen.getByRole('button', { name: `Remove ${removed}` });
        remove.focus();

        fireEvent.click(remove);
        rerender(rackWith(after));

        expect(screen.getByRole('button', { name: next })).toHaveFocus();
    });

    it('moves focus to the next card after a removal from a menu the keyboard opened', () => {
        const { rerender } = render(rackWith(mockDevices));
        const head = screen.getByRole('button', { name: 'Open Compressor' });
        head.focus();

        fireEvent.keyDown(head, { key: 'ContextMenu' });
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
        rerender(rackWith(mockDevices.slice(1)));

        expect(screen.getByRole('button', { name: 'Open EQ' })).toHaveFocus();
    });

    it('moves focus on when a key activates Remove in a menu the pointer opened', () => {
        const { rerender } = render(rackWith(mockDevices));

        fireEvent.contextMenu(screen.getByTestId('device-card-device-1'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
        rerender(rackWith(mockDevices.slice(1)));

        expect(screen.getByRole('button', { name: 'Open EQ' })).toHaveFocus();
    });

    it('moves no focus on when the pointer clicks Remove in a menu the keyboard opened', () => {
        const { rerender } = render(rackWith(mockDevices));
        const head = screen.getByRole('button', { name: 'Open Compressor' });
        head.focus();

        fireEvent.keyDown(head, { key: 'ContextMenu' });
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }), { detail: 1 });
        rerender(rackWith(mockDevices.slice(1)));

        expect(document.body).toHaveFocus();
    });

    it('moves no focus for a later removal of a device whose removal by keyboard was refused', async () => {
        mockRemovalStatus.mockReturnValueOnce('not-applied');
        const { rerender } = render(rackWith(mockDevices));
        const remove = screen.getByRole('button', { name: 'Remove Compressor' });
        remove.focus();

        fireEvent.click(remove);
        await act(() => Promise.resolve());
        rerender(rackWith(mockDevices.slice(1)));

        expect(document.body).toHaveFocus();
    });

    it('moves focus to no other card after a removal by pointer', () => {
        const { rerender } = render(rackWith(mockDevices));
        const remove = screen.getByRole('button', { name: 'Remove Compressor' });
        remove.focus();

        fireEvent.click(remove, { detail: 1 });
        rerender(rackWith(mockDevices.slice(1)));

        expect(document.body).toHaveFocus();
    });

    it('leaves focus where it went while a removal by keyboard was under way', () => {
        const outside = document.body.appendChild(document.createElement('button'));
        const { rerender } = render(rackWith(mockDevices));
        const remove = screen.getByRole('button', { name: 'Remove Compressor' });
        remove.focus();

        fireEvent.click(remove);
        outside.focus();
        rerender(rackWith(mockDevices.slice(1)));

        expect(outside).toHaveFocus();
        outside.remove();
    });

    it('offers state replacement when nothing but the failed-restore marker changes', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({ scannedPlugins: [{ id: 'path-hash', name: 'Late CLAP', format: 'clap' }] });
        mockActivationState.mockReturnValue({ byInstanceId: { 'late-instance': { status: 'active' } } });
        const track = externalPluginTrack('path-hash', 'late-instance', 'Late CLAP');
        const { rerender } = render(<TrackDevicesSection track={track} onSelectDevice={mockOnSelectDevice} />);
        expect(screen.queryByLabelText('Replace saved state for Late CLAP')).not.toBeInTheDocument();

        mockHasRestoreFailure.mockReturnValue(true);
        mockFailureState.mockReturnValue({ version: 1 });
        rerender(<TrackDevicesSection track={track} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByLabelText('Replace saved state for Late CLAP')).toBeInTheDocument();
    });

    it('puts out the lamp of an unavailable device that is not bypassed', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'gone-instance': { status: 'error', message: 'the plugin is gone' } },
        });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'gone-instance', 'Gone CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        const lamp = screen.getByRole('button', { name: 'Gone CLAP unavailable' }).firstElementChild;
        expect(lamp).not.toHaveClass('daw-led');
        expect(lamp).toHaveClass('border', 'border-choice-edge');
    });

    it('keeps the focus hand-off through another change to the rack while the removal is under way', () => {
        const { rerender } = render(rackWith(mockDevices));
        const remove = screen.getByRole('button', { name: 'Remove Compressor' });
        remove.focus();

        fireEvent.click(remove);
        const changed = mockDevices.map((device) => ({ ...device, bypassed: false }));
        rerender(rackWith(changed));
        rerender(rackWith(changed.slice(1)));

        expect(screen.getByRole('button', { name: 'Open EQ' })).toHaveFocus();
    });

    it('moves no focus on when another track is shown while the removal is under way', () => {
        const { rerender } = render(rackWith(mockDevices));
        const remove = screen.getByRole('button', { name: 'Remove Compressor' });
        remove.focus();

        fireEvent.click(remove);
        const otherDevices = mockDevices.map((device) => ({ ...device, id: `other-${device.id}` }));
        rerender(
            <TrackDevicesSection
                track={{ ...mockTrack, id: 'track-2', devices: otherDevices }}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        expect(document.body).toHaveFocus();
    });

    // jsdom applies no stylesheet, so what shows the keys is read from their classes.
    it('gives the head keys their reveal for keyboard focus and for touch', () => {
        render(<TrackDevicesSection track={mockTrack} onSelectDevice={mockOnSelectDevice} />);

        const keys = screen.getByRole('button', { name: 'Remove Compressor' }).parentElement;

        expect(screen.getByTestId('device-card-device-1')).toHaveClass('group/device');
        expect(keys).toHaveClass('opacity-0', 'group-has-[:focus-visible]/device:opacity-100');
        expect(keys).toHaveClass('[@media(hover:none)]:static', '[@media(hover:none)]:opacity-100');
        expect(keys).toHaveClass('[@media(any-pointer:coarse)]:static', '[@media(any-pointer:coarse)]:opacity-100');
    });

    it('keeps an open editor key shown beside the head, with the kind left clear of it', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({ scannedPlugins: [{ id: 'path-hash', name: 'Shown CLAP', format: 'clap' }] });
        mockActivationState.mockReturnValue({ byInstanceId: { 'shown-instance': { status: 'active' } } });
        mockGuiState.mockReturnValue({ byInstanceId: { 'shown-instance': { isOpen: true } } });

        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'shown-instance', 'Shown CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );

        const editorKey = screen.getByRole('button', { name: 'Close editor for Shown CLAP' });
        const removeKey = screen.getByRole('button', { name: 'Remove Shown CLAP' });
        expect(editorKey).not.toHaveClass('opacity-0');
        expect(editorKey.parentElement).not.toHaveClass('opacity-0');
        expect(editorKey.parentElement).not.toHaveClass('absolute');
        expect(removeKey).toHaveClass('opacity-0', 'group-has-[:focus-visible]/device:opacity-100');
        expect(screen.getByText('CLAP')).toHaveClass('min-w-0');
        expect(screen.getByText('CLAP')).not.toHaveClass('group-hover/device:opacity-0');
    });

    it('names an unscanned plugin card with the format of the name the project stores it by', () => {
        const track = externalPluginTrack('path-hash', 'unscanned-instance', 'Unscanned');
        const devices = track.devices.map((device) => ({ ...device, externalPluginPortableId: 'vst3:com.vendor.x' }));

        render(<TrackDevicesSection track={{ ...track, devices }} onSelectDevice={mockOnSelectDevice} />);

        expect(within(screen.getByTestId('device-card-external-slot')).getByText('VST3')).toBeInTheDocument();
    });

    it('leaves the device closed on a click of the status row, the row padding or a disabled lamp', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockActivationState.mockReturnValue({
            byInstanceId: { 'gone-instance': { status: 'error', message: 'the plugin is gone' } },
        });
        render(
            <TrackDevicesSection
                track={externalPluginTrack('path-hash', 'gone-instance', 'Gone CLAP')}
                onSelectDevice={mockOnSelectDevice}
            />
        );
        const lamp = screen.getByRole('button', { name: 'Gone CLAP unavailable' });
        const headRow = lamp.parentElement;
        if (!headRow) {
            throw new Error('expected the lamp to sit in the head row');
        }

        fireEvent.click(screen.getByText('Unavailable'));
        fireEvent.click(screen.getByText('the plugin is gone'));
        fireEvent.click(headRow);
        fireEvent.click(screen.getByTestId('device-card-external-slot'));
        fireEvent.click(lamp);

        expect(lamp).toBeDisabled();
        expect(mockOnSelectDevice).not.toHaveBeenCalled();
        expect(mockShowDevicePanelForType).not.toHaveBeenCalled();
        expect(mockExecuteUserAppAction).not.toHaveBeenCalled();
    });

    it('disambiguates duplicate devices by chain position across card controls and keeps unique cards plain', () => {
        const devices: Device[] = [
            { id: 'device-1', name: 'Gate', type: 'builtin-gate', bypassed: false, parameterValues: {} },
            { id: 'device-2', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
            { id: 'device-3', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
            { id: 'device-4', name: 'Compressor', type: 'builtin-compressor', bypassed: true, parameterValues: {} },
        ];
        render(<TrackDevicesSection track={{ ...mockTrack, devices }} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByRole('group', { name: 'Gate device' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Gate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open Gate' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Gate' })).toBeInTheDocument();

        expect(screen.getByRole('group', { name: 'Compressor, insert 2 device' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Bypass Compressor, insert 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open Compressor, insert 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Compressor, insert 2' })).toBeInTheDocument();

        expect(screen.getByRole('group', { name: 'Compressor, insert 4 device' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Enable Compressor, insert 4' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open Compressor, insert 4' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Remove Compressor, insert 4' })).toBeInTheDocument();

        expect(screen.getAllByText('Compressor')).toHaveLength(2);

        fireEvent.contextMenu(screen.getByTestId('device-card-device-4'));
        expect(screen.getByRole('menu', { name: 'Compressor, insert 4 actions' })).toBeInTheDocument();
    });

    it('targets the specific duplicate device when clicking Bypass and Remove', () => {
        const devices: Device[] = [
            { id: 'device-1', name: 'Gate', type: 'builtin-gate', bypassed: false, parameterValues: {} },
            { id: 'device-2', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
            { id: 'device-3', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
            { id: 'device-4', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
        ];
        render(<TrackDevicesSection track={{ ...mockTrack, devices }} onSelectDevice={mockOnSelectDevice} />);

        fireEvent.click(screen.getByRole('button', { name: 'Bypass Compressor, insert 4' }));
        expect(mockExecuteUserAppAction).toHaveBeenLastCalledWith({
            type: 'bypassDevice',
            payload: { deviceId: 'device-4', bypassed: true },
        });

        fireEvent.click(screen.getByRole('button', { name: 'Remove Compressor, insert 4' }));
        expect(mockExecuteRemoveDeviceAction).toHaveBeenLastCalledWith('device-4');
    });

    it('keeps renamed devices plain without insert numbers', () => {
        const devices: Device[] = [
            {
                id: 'device-1',
                name: 'Glue Compressor',
                type: 'builtin-compressor',
                bypassed: false,
                parameterValues: {},
            },
            { id: 'device-2', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
        ];
        render(<TrackDevicesSection track={{ ...mockTrack, devices }} onSelectDevice={mockOnSelectDevice} />);

        expect(screen.getByRole('group', { name: 'Glue Compressor device' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Compressor device' })).toBeInTheDocument();
    });

    it('updates duplicate device accessible names automatically when reordered', () => {
        const initial: Device[] = [
            { id: 'device-1', name: 'Gate', type: 'builtin-gate', bypassed: false, parameterValues: {} },
            { id: 'device-2', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
            { id: 'device-3', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
            { id: 'device-4', name: 'Compressor', type: 'builtin-compressor', bypassed: false, parameterValues: {} },
        ];
        const reordered: Device[] = [initial[1]!, initial[0]!, initial[3]!, initial[2]!];
        const { rerender } = render(rackWith(initial));

        expect(screen.getByRole('button', { name: 'Open Compressor, insert 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open Compressor, insert 4' })).toBeInTheDocument();

        rerender(rackWith(reordered));

        expect(screen.getByRole('button', { name: 'Open Compressor, insert 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Open Compressor, insert 3' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Open Compressor, insert 2' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Open Compressor, insert 4' })).not.toBeInTheDocument();
    });

    it('disambiguates editor, unavailable, retry, and replace-state controls for duplicate external plugins', () => {
        mockGetPlatformCapabilities.mockReturnValue({ hasNativePlugins: true });
        mockScanState.mockReturnValue({
            scannedPlugins: [{ id: 'path-hash', name: 'Twin CLAP', format: 'clap', has_custom_ui: true }],
        });
        mockActivationState.mockReturnValue({
            byInstanceId: {
                'inst-1': { status: 'active' },
                'inst-2': { status: 'error', message: 'the plugin rejected its chunk' },
            },
        });
        mockHasRestoreFailure.mockImplementation((instanceId) => instanceId === 'inst-2');

        const devices: Device[] = [
            {
                id: 'ext-1',
                name: 'Twin CLAP',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'path-hash',
                externalInstanceId: 'inst-1',
            },
            {
                id: 'ext-2',
                name: 'Twin CLAP',
                type: 'external-plugin',
                bypassed: false,
                parameterValues: {},
                externalPluginId: 'path-hash',
                externalInstanceId: 'inst-2',
            },
        ];
        render(rackWith(devices));

        expect(screen.getByRole('button', { name: 'Open editor for Twin CLAP, insert 1' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Twin CLAP, insert 2 unavailable' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Retry Twin CLAP, insert 2' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Replace saved state for Twin CLAP, insert 2' })).toBeInTheDocument();
    });
});
