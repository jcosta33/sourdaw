import { type ComponentProps } from 'react';

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { PluginBrowser } from '../PluginBrowser';

// The shared setup stubs the tooltip out; the plugin row cases observe the real one.
vi.unmock('#/components/ui/tooltip');

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(),
}));

vi.mock('#/modules/PluginHost/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/stores')>()),
    pluginScanStore: {},
    defaultPluginScanState: {
        scannedPlugins: [],
        isScanning: false,
        errors: [],
        notices: [],
        scanPaths: [],
        lastScanTime: null,
    },
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    startPluginScan: vi.fn(),
    cancelPluginScan: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

vi.mock('#/utils/platformCapabilities', () => ({
    getPlatformCapabilities: vi.fn(() => ({ hasNativePlugins: true })),
    DISABLED_REASONS: { nativePlugins: 'Native plugins require desktop app' },
}));

const { useStore } = await import('#/infra/store/useStore');
const { startPluginScan, cancelPluginScan } = await import('#/modules/PluginHost/useCases');
const { executeUserAppAction } = await import('#/modules/Command/useCases');
const { getPlatformCapabilities } = await import('#/utils/platformCapabilities');
// The refusal test drives the real wrapper over the real admission gate, so it
// observes what the user gets rather than the mocked dispatch seam.
const realCommandUseCases =
    await vi.importActual<typeof import('#/modules/Command/useCases')>('#/modules/Command/useCases');

const mockPlugins = [
    { id: 'p1', name: 'Test VST', vendor: 'TestCorp', category: 'effect', format: 'vst3', num_parameters: 10 },
    { id: 'p2', name: 'CLAP Synth', vendor: 'SynthCo', category: 'instrument', format: 'clap', num_parameters: 25 },
    { id: 'p3', name: 'CLAP Filter', vendor: 'AudioDev', category: 'effect', format: 'clap', num_parameters: 5 },
    { id: 'p4', name: 'AU Filter', vendor: 'AudioDev', category: 'effect', format: 'au', num_parameters: 5 },
    { id: 'p5', name: 'Legacy Comp', vendor: 'AudioDev', category: 'effect', format: 'vst2', num_parameters: 5 },
];

const notificationEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

type ScanState = {
    scannedPlugins: typeof mockPlugins;
    isScanning: boolean;
    scanProgress?: { scanned: number; total: number } | null;
    errors: string[];
    notices: string[];
};

const mockScanState = (overrides: Partial<ScanState> = {}): void => {
    vi.mocked(useStore).mockReturnValue({
        scannedPlugins: [],
        isScanning: false,
        errors: [],
        notices: [],
        ...overrides,
    });
};

const renderBrowser = (props: Partial<ComponentProps<typeof PluginBrowser>> = {}) =>
    render(
        <TooltipProvider delayDuration={0}>
            <PluginBrowser selectedTrackId={null} searchQuery="" {...props} />
        </TooltipProvider>
    );

const row = (name: string): HTMLElement => screen.getByRole('button', { name });
const queryRow = (name: string): HTMLElement | null => screen.queryByRole('button', { name });
const titleRow = (): HTMLElement | null => screen.getByText('Plugins').parentElement;

describe('PluginBrowser', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        setNotificationEventBus(notificationEventBus);
        mockScanState();
        (getPlatformCapabilities as ReturnType<typeof vi.fn>).mockReturnValue({ hasNativePlugins: true });
    });

    afterEach(() => {
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
    });

    it('titles its group Plugins and puts no total beside the title', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        expect(screen.getByRole('group', { name: 'Plugins' })).toContainElement(screen.getByText('Plugins'));
        expect(titleRow()).toHaveTextContent(/^PluginsRescan$/);
    });

    it('has no search field of its own', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('says none were found and offers one key to scan', () => {
        renderBrowser();

        expect(screen.getByText('No external plugins found')).toBeInTheDocument();
        expect(screen.getAllByRole('button')).toEqual([row('Scan Plugins')]);
        expect(titleRow()).toHaveTextContent(/^Plugins$/);

        fireEvent.click(row('Scan Plugins'));

        expect(startPluginScan).toHaveBeenCalledOnce();
    });

    it('rescans from the key in the title row once plugins are known', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();
        const rescan = row('Rescan plugins');

        expect(rescan).toHaveTextContent('Rescan');
        expect(titleRow()).toContainElement(rescan);
        expect(queryRow('Scan Plugins')).not.toBeInTheDocument();

        fireEvent.click(rescan);

        expect(startPluginScan).toHaveBeenCalledOnce();
    });

    it('shows one still line and a disabled Rescan key during a first scan', () => {
        mockScanState({ isScanning: true });

        renderBrowser();
        const line = screen.getByText('Scanning for plugins…').parentElement;

        expect(line).toHaveClass('h-[26px]', 'text-[11px]');
        expect(line?.querySelector('svg')).toHaveClass('lucide-refresh-cw');
        expect(line?.querySelector('[class*="animate-"]')).toBeNull();
        expect(line).not.toHaveClass('animate-pulse');
        expect(row('Rescan plugins')).toBeDisabled();
        expect(screen.queryByText('No external plugins found')).not.toBeInTheDocument();
        expect(queryRow('Scan Plugins')).not.toBeInTheDocument();
    });

    it('keeps known plugins listed and usable while scanning', () => {
        mockScanState({ scannedPlugins: mockPlugins, isScanning: true });

        renderBrowser({ selectedTrackId: 'track1' });

        expect(screen.getByText('Scanning for plugins…')).toBeInTheDocument();
        expect(row('Rescan plugins')).toBeDisabled();

        fireEvent.click(row('CLAP Filter'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'loadExternalPlugin',
            payload: { pluginId: 'p3', trackId: 'track1' },
        });
    });

    it('groups plugins under one fold row per supported format, with its count', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        expect(row('CLAP 2')).toHaveAttribute('aria-expanded', 'true');
        expect(row('VST3 1')).toHaveAttribute('aria-expanded', 'true');
        expect(queryRow('AU 1')).not.toBeInTheDocument();
        expect(queryRow('VST2 1')).not.toBeInTheDocument();
    });

    it('closes and opens a format group and says which it is', () => {
        mockScanState({ scannedPlugins: mockPlugins });
        renderBrowser();

        fireEvent.click(row('CLAP 2'));

        expect(row('CLAP 2')).toHaveAttribute('aria-expanded', 'false');
        expect(queryRow('CLAP Synth')).not.toBeInTheDocument();
        expect(queryRow('CLAP Filter')).not.toBeInTheDocument();
        expect(row('Test VST')).toBeInTheDocument();

        fireEvent.click(row('CLAP 2'));

        expect(row('CLAP 2')).toHaveAttribute('aria-expanded', 'true');
        expect(row('CLAP Synth')).toBeInTheDocument();
    });

    it('does not advertise unsupported scanned plugin formats', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        expect(row('CLAP Synth')).toBeInTheDocument();
        expect(screen.queryByText('AU Filter')).not.toBeInTheDocument();
        expect(screen.queryByText('Legacy Comp')).not.toBeInTheDocument();
    });

    it('names a plugin row by its plugin and describes its maker, category and click', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        expect(row('Test VST')).toHaveClass('h-8');
        expect(row('Test VST')).toHaveAccessibleDescription('TestCorp, Effect. Click to create a new track');
        expect(row('Test VST')).not.toHaveTextContent('vst3');
        expect(row('Test VST').querySelector('svg')).toHaveClass('lucide-plug');
    });

    it('shows a plugin row description as its tooltip', async () => {
        mockScanState({ scannedPlugins: mockPlugins });
        renderBrowser({ selectedTrackId: 'track1' });

        fireEvent.pointerMove(row('CLAP Synth'), { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent(
            'SynthCo, Instrument. Click to load onto selected track'
        );
    });

    it('describes only the click for a plugin that names no maker or category', () => {
        mockScanState({
            scannedPlugins: [{ id: 'p6', name: 'Bare', vendor: '', category: '', format: 'clap', num_parameters: 0 }],
        });

        renderBrowser();

        expect(row('Bare')).toHaveAccessibleDescription('Click to create a new track');
    });

    it('marks a plugin row with a plus only when a track is selected', () => {
        mockScanState({ scannedPlugins: mockPlugins });
        const { unmount } = renderBrowser();

        expect(row('CLAP Filter').querySelector('svg.lucide-plus')).toBeNull();
        unmount();

        renderBrowser({ selectedTrackId: 'track1' });

        expect(row('CLAP Filter').querySelector('svg.lucide-plus')).toHaveClass(
            'opacity-0',
            'group-hover/browser-row:opacity-100',
            'group-focus-visible/browser-row:opacity-100'
        );
    });

    it('takes one press from a held Enter on a plugin row', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser();

        // False means the default, which is what presses the button, was prevented.
        expect(fireEvent.keyDown(row('CLAP Filter'), { key: 'Enter', repeat: true })).toBe(false);
    });

    it('should show desktop-only notice when native plugins not available', () => {
        (getPlatformCapabilities as ReturnType<typeof vi.fn>).mockReturnValue({ hasNativePlugins: false });

        renderBrowser();
        const group = screen.getByRole('group', { name: 'Plugins' });

        expect(screen.getByText('Plugins')).toBeVisible();
        expect(group).toContainElement(screen.getByText('CLAP and VST®3 plugins require the desktop app'));
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('dispatches the external-plugin command for a selected track', () => {
        mockScanState({ scannedPlugins: mockPlugins });
        renderBrowser({ selectedTrackId: 'track1' });

        fireEvent.click(row('CLAP Filter'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'loadExternalPlugin',
            payload: { pluginId: 'p3', trackId: 'track1' },
        });
    });

    // ── loading with no selected track ⇒ handler owns materialization ─

    it('dispatches an unbound external-plugin command for an instrument with no selected track', () => {
        mockScanState({ scannedPlugins: mockPlugins });
        renderBrowser();

        fireEvent.click(row('CLAP Synth'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'loadExternalPlugin',
            payload: { pluginId: 'p2' },
        });
    });

    it('tells the user when the project refuses to load the plugin', async () => {
        mockScanState({ scannedPlugins: mockPlugins });
        registerHandlerMap({
            loadExternalPlugin: {
                describe: () => ({ label: 'Load external plugin' }),
                execute: () => {},
                undoable: false,
            },
        });
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'revision-1',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        vi.mocked(executeUserAppAction).mockImplementationOnce(realCommandUseCases.executeUserAppAction);

        renderBrowser({ selectedTrackId: 'track1' });
        fireEvent.click(row('CLAP Filter'));

        await waitFor(() => {
            expect(notificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
                message: 'Project repair is required before project actions can execute',
                level: 'warning',
            });
        });
    });

    it('leaves track-kind materialization to the command handler for an effect', () => {
        mockScanState({ scannedPlugins: mockPlugins });
        renderBrowser();

        fireEvent.click(row('CLAP Filter'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'loadExternalPlugin',
            payload: { pluginId: 'p3' },
        });
    });

    // ── the browser's search query filters the list ───────────────────────────

    it.each([
        { field: 'name', searchQuery: '  FILTER ', match: 'CLAP Filter', others: ['CLAP Synth', 'Test VST'] },
        { field: 'maker', searchQuery: 'testcorp', match: 'Test VST', others: ['CLAP Synth', 'CLAP Filter'] },
        { field: 'category', searchQuery: 'instrument', match: 'CLAP Synth', others: ['CLAP Filter', 'Test VST'] },
    ])('filters plugins by $field', ({ searchQuery, match, others }) => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser({ searchQuery });

        expect(row(match)).toBeInTheDocument();
        for (const other of others) {
            expect(queryRow(other)).not.toBeInTheDocument();
        }
    });

    it('drops the fold row of a format with no match and counts only matches', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser({ searchQuery: 'synth' });

        expect(row('CLAP 1')).toBeInTheDocument();
        expect(queryRow('VST3 1')).not.toBeInTheDocument();
    });

    it('says in one sentence that no plugin matches, and keeps the Rescan key', () => {
        mockScanState({ scannedPlugins: mockPlugins });

        renderBrowser({ searchQuery: 'zzznomatch' });

        expect(screen.getByText('No plugins match "zzznomatch"')).toHaveClass('text-xs', 'text-text-secondary');
        expect(screen.getAllByRole('button')).toEqual([row('Rescan plugins')]);
    });

    // ── what the last scan reported ───────────────────────────────────────────

    it('shows scan errors and notices once the scan is over, at 11px', () => {
        mockScanState({ errors: ['Scan failed'], notices: ['One plugin was skipped'] });

        renderBrowser();

        expect(screen.getByText('Scan failed').parentElement).toHaveClass('text-[11px]', 'text-destructive');
        expect(screen.getByText('One plugin was skipped').parentElement).toHaveClass(
            'text-[11px]',
            'text-muted-foreground'
        );
    });

    it('holds scan errors and notices back while a scan runs', () => {
        mockScanState({ isScanning: true, errors: ['Scan failed'], notices: ['One plugin was skipped'] });

        renderBrowser();

        expect(screen.queryByText('Scan failed')).not.toBeInTheDocument();
        expect(screen.queryByText('One plugin was skipped')).not.toBeInTheDocument();
    });

    it('renders chunk scan progress and invokes cancelPluginScan when Cancel is clicked', () => {
        mockScanState({ isScanning: true, scanProgress: { scanned: 128, total: 300 } });

        renderBrowser();

        expect(screen.getByText('Scanning for plugins (128/300)…')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(cancelPluginScan).toHaveBeenCalledTimes(1);
    });
});
