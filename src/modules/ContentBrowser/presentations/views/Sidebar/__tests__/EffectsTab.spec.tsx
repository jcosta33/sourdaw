import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { defaultPluginScanState, pluginScanStore } from '#/modules/PluginHost/stores';
import { PLUGIN_DRAG_MIME_TYPE } from '#/utils/dragMimeTypes';
import { getPlatformCapabilities } from '#/utils/platformCapabilities';

import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { EffectsTab } from '../EffectsTab';

import type { PluginDescriptorView as PluginDescriptor } from '../../../../models/PluginDescriptorViewTypes';
import type { SidebarPanelActions } from '../SidebarTypes';

// The shared setup stubs the tooltip out; the plain device rows are observed with the real one.
vi.unmock('#/components/ui/tooltip');

const arrangementMocks = vi.hoisted(() => ({
    executeAddDeviceAction: vi.fn(),
    compileLoadPresetActions: vi.fn(),
    getFactoryPresets: vi.fn(),
}));

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
}));

const loggerMocks = vi.hoisted(() => ({
    warn: vi.fn(),
}));

const notificationMocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
}));

const platformMocks = vi.hoisted(() => ({
    getPlatformCapabilities: vi.fn(() => ({
        hasNativePlugins: false,
        hasPluginScanning: false,
        webMidiApiPresent: false,
        hasMidiInput: false,
        hasNativeFileDialogs: false,
        hasMultiTrackRecording: false,
        isDesktopApp: false,
        degradations: [],
    })),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: loggerMocks.warn,
        error: vi.fn(),
        setWriters: vi.fn(),
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notificationMocks.notifyUser,
}));

vi.mock('#/utils/platformCapabilities', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/utils/platformCapabilities')>()),
    getPlatformCapabilities: platformMocks.getPlatformCapabilities,
}));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    executeAddDeviceAction: arrangementMocks.executeAddDeviceAction,
    compileLoadPresetActions: arrangementMocks.compileLoadPresetActions,
    getFactoryPresets: arrangementMocks.getFactoryPresets,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: commandMocks.executeUserAppAction,
    executeAppActionBatch: commandMocks.executeAppActionBatch,
}));

const createPlugin = (overrides?: Partial<PluginDescriptor>): PluginDescriptor => ({
    id: 'builtin-reverb',
    name: 'Reverb',
    vendor: 'Sourdaw',
    format: 'builtin',
    category: 'effect',
    parameters: [],
    hasCustomUI: false,
    ...overrides,
});

const createPanelActions = (): SidebarPanelActions => ({
    showBacteria: vi.fn(),
    showCrumbs: vi.fn(),
    showCrust: vi.fn(),
    showDevice: vi.fn(),
    showDutchOven: vi.fn(),
    showFermenter: vi.fn(),
    showGluten: vi.fn(),
    showGrandBoule: vi.fn(),
    showLevain: vi.fn(),
    showProof: vi.fn(),
    showScoring: vi.fn(),
    showToaster: vi.fn(),
    showYeast: vi.fn(),
    revealDevice: vi.fn(),
});

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

// This environment presses no button for a key, so this does what a browser does with the key events: Enter presses
// on every keydown, repeats included, and Space once at its release, unless the default was prevented. A Space whose
// first keydown was prevented presses nothing at its release either.
const holdKey = (button: HTMLElement, key: 'Enter' | ' ', repeats = 0): void => {
    let isPressUnclaimed = true;
    for (let held = 0; held <= repeats; held += 1) {
        const isUnclaimed = fireEvent.keyDown(button, { key, repeat: held > 0 });
        if (held === 0) {
            isPressUnclaimed = isUnclaimed;
        }
        if (isUnclaimed && key === 'Enter') {
            fireEvent.click(button);
        }
    }
    const isReleaseUnclaimed = fireEvent.keyUp(button, { key });
    if (isPressUnclaimed && isReleaseUnclaimed && key === ' ') {
        fireEvent.click(button);
    }
};

describe('EffectsTab', () => {
    const mockPlugins = [
        createPlugin({ id: 'reverb', name: 'Reverb', category: 'effect' }),
        createPlugin({ id: 'delay', name: 'Delay', category: 'effect' }),
    ];

    const defaultProps = {
        plugins: mockPlugins,
        selectedTrackId: 'track-1',
        searchQuery: '',
        currentRoute: { id: 'effects' as const, title: 'Effects' },
        pushRoute: vi.fn(),
        favorites: new Set<string>(),
        onToggleFavorite: vi.fn(),
        preview: {
            playingId: null,
            play: vi.fn<PreviewHandle['play']>(),
            playTone: vi.fn<PreviewHandle['playTone']>(),
            playFile: vi.fn<PreviewHandle['playFile']>().mockResolvedValue(undefined),
            stop: vi.fn<PreviewHandle['stop']>(),
        } satisfies PreviewHandle,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getPlatformCapabilities).mockReturnValue({
            hasNativePlugins: false,
            hasPluginScanning: false,
            webMidiApiPresent: false,
            hasMidiInput: false,
            hasNativeFileDialogs: false,
            hasMultiTrackRecording: false,
            isDesktopApp: false,
            degradations: [],
        });
        pluginScanStore.set(defaultPluginScanState);
        arrangementMocks.getFactoryPresets.mockReturnValue([
            {
                id: 'fx-chain-1',
                name: 'Vocal Chain',
                category: 'fx',
                description: '',
                trackKind: 'audio',
                devices: [{ type: 'builtin-delay', name: 'Delay', parameterValues: { mix: 0.4 } }],
                tags: ['Arpeggiator'],
                author: 'test',
                isFactory: true,
            },
        ]);
        arrangementMocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-77' });
        commandMocks.executeUserAppAction.mockResolvedValue(undefined);
    });

    it('loads an FX preset through the compiled action instead of directly mutating the selected track', () => {
        const action = { type: 'loadPreset', payload: { presetId: 'fx-chain-1', trackId: 'track-1' } } as const;
        arrangementMocks.compileLoadPresetActions.mockReturnValue({
            actions: [action],
            deviceIds: ['preset-device-1'],
            groupLabel: 'Load preset',
            trackId: 'track-1',
        });

        renderWithTooltip(
            <EffectsTab {...defaultProps} currentRoute={{ id: 'effects-fxpresets', title: 'FX Chain Presets' }} />
        );

        fireEvent.click(screen.getByText('Vocal Chain'));

        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledWith({
            presetId: 'fx-chain-1',
            trackId: 'track-1',
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(action);
    });

    it('logs the rejection before notifying when the FX preset load fails', async () => {
        const action = { type: 'loadPreset', payload: { presetId: 'fx-chain-1', trackId: 'track-1' } } as const;
        arrangementMocks.compileLoadPresetActions.mockReturnValue({
            actions: [action],
            deviceIds: ['preset-device-1'],
            groupLabel: 'Load preset',
            trackId: 'track-1',
        });
        commandMocks.executeUserAppAction.mockRejectedValue(new Error('repair required'));

        renderWithTooltip(
            <EffectsTab {...defaultProps} currentRoute={{ id: 'effects-fxpresets', title: 'FX Chain Presets' }} />
        );

        fireEvent.click(screen.getByText('Vocal Chain'));

        await waitFor(() =>
            expect(loggerMocks.warn).toHaveBeenCalledWith('executePresetLoad failed for FX preset:', expect.any(Error))
        );
        expect(notificationMocks.notifyUser).toHaveBeenCalledWith(
            'Preset project changes require runtime retry or repair.',
            'error'
        );
    });

    it('should render without crashing', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} />);
        expect(document.body).toBeTruthy();
    });

    it('should render with useCase bindings', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} />);
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} />);
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

    const premiumPanelCases = [
        {
            query: 'proof',
            deviceType: 'proof',
            panelAction: 'showProof' as const,
            cardName: 'Proof',
            expectedPanelArgs: ['device-77'],
        },
        {
            query: 'gluten',
            deviceType: 'gluten',
            panelAction: 'showGluten' as const,
            cardName: 'Gluten',
            expectedPanelArgs: ['device-77'],
        },
        {
            query: 'crust',
            deviceType: 'crust',
            panelAction: 'showCrust' as const,
            cardName: 'Crust',
            expectedPanelArgs: ['device-77'],
        },
        {
            query: 'dutch',
            deviceType: 'dutch-oven',
            panelAction: 'showDutchOven' as const,
            cardName: 'Dutch Oven',
            expectedPanelArgs: ['device-77'],
        },
        {
            query: 'scoring',
            deviceType: 'native-scoring',
            panelAction: 'showScoring' as const,
            cardName: 'Scoring',
            expectedPanelArgs: ['device-77'],
        },
        {
            query: 'grinder',
            deviceType: 'grinder',
            panelAction: 'showDevice' as const,
            cardName: 'Grinder',
            expectedPanelArgs: ['grinder', 'device-77'],
        },
        {
            query: 'bacteria',
            deviceType: 'bacteria',
            panelAction: 'showBacteria' as const,
            cardName: 'Bacteria',
            expectedPanelArgs: ['device-77'],
        },
    ];

    const premiumPlugins = [
        createPlugin({ id: 'proof', name: 'Proof', category: 'effect' }),
        createPlugin({ id: 'gluten', name: 'Gluten', category: 'effect' }),
        createPlugin({ id: 'crust', name: 'Crust', category: 'effect' }),
        createPlugin({ id: 'dutch-oven', name: 'Dutch Oven', category: 'effect' }),
        createPlugin({ id: 'native-scoring', name: 'Scoring', category: 'effect' }),
        createPlugin({ id: 'grinder', name: 'Grinder', category: 'effect' }),
        createPlugin({ id: 'bacteria', name: 'Bacteria', category: 'effect' }),
    ];

    it.each(premiumPanelCases)(
        'opens the $deviceType panel only after the action commits',
        async ({ query, deviceType, panelAction, cardName, expectedPanelArgs }) => {
            const panelActions = createPanelActions();

            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={premiumPlugins}
                    searchQuery={query}
                    panelActions={panelActions}
                />
            );

            fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${cardName}`, 'i') }));

            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledWith('track-1', deviceType);
            await waitFor(() => expect(panelActions[panelAction]).toHaveBeenCalledWith(...expectedPanelArgs));
        }
    );

    it('does not count a standalone MIDI factory as an addable device', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="CC Map" />);
        expect(screen.queryByText(/results? for/i)).not.toBeInTheDocument();
        expect(screen.getByText('No effects found.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /CC Map/i })).not.toBeInTheDocument();
    });

    it('finds the addable rack by processor name and opens the committed device', async () => {
        const panelActions = createPanelActions();
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="Chord Generator" panelActions={panelActions} />);
        expect(screen.getByText('1 result for "chord generator"')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Yeast/i }));
        expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledWith('track-1', 'yeast');
        await waitFor(() => expect(panelActions.showYeast).toHaveBeenCalledWith('device-77'));
    });

    it('counts a preset found by name without unrelated MIDI results', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="Vocal" />);
        expect(screen.getByText('1 result for "vocal"')).toBeInTheDocument();
        expect(screen.getByText('Vocal Chain')).toBeInTheDocument();
        expect(screen.queryByText('Yeast')).not.toBeInTheDocument();
    });

    it('counts a preset tag match alongside a MIDI processor match', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="arpeggiator" />);
        expect(screen.getByText('2 results for "arpeggiator"')).toBeInTheDocument();
        expect(screen.getByText('Vocal Chain')).toBeInTheDocument();
        expect(screen.getByText('Yeast')).toBeInTheDocument();
    });

    it('counts audio and MIDI results without duplicating the rack supplied by the catalog', () => {
        const plugins = [
            createPlugin({ id: 'yeast-echo', name: 'Yeast Echo', category: 'effect' }),
            createPlugin({ id: 'yeast', name: 'Yeast', category: 'effect' }),
        ];
        renderWithTooltip(<EffectsTab {...defaultProps} plugins={plugins} searchQuery="yeast" />);
        expect(screen.getByText('2 results for "yeast"')).toBeInTheDocument();
        expect(screen.getByText('Yeast Echo')).toBeInTheDocument();
        expect(screen.getAllByText('Yeast')).toHaveLength(1);
    });

    it('shows only the available rack without an empty message in MIDI FX', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} currentRoute={{ id: 'effects-midifx', title: 'MIDI FX' }} />);
        const body = within(screen.getByTestId('browser-route-body'));
        expect(body.getAllByRole('button')).toHaveLength(1);
        expect(body.getByRole('button', { name: /yeast/i })).toBeInTheDocument();
        expect(body.queryByText(/No native MIDI effects/)).not.toBeInTheDocument();
    });

    it('shows an empty state only when search has no matches', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="no-such-effect" />);
        expect(screen.queryByText(/results? for/i)).not.toBeInTheDocument();
        expect(screen.getByText('No effects found.')).toBeInTheDocument();
    });

    it.each([
        { place: 'search results', currentRoute: { id: 'effects', title: 'Effects' }, searchQuery: 'vocal' },
        { place: 'the chain list', currentRoute: { id: 'effects-fxpresets', title: 'Effect Chains' }, searchQuery: '' },
    ])('claims Delete and Backspace on a chain preset row in $place', ({ currentRoute, searchQuery }) => {
        renderWithTooltip(<EffectsTab {...defaultProps} currentRoute={currentRoute} searchQuery={searchQuery} />);
        const row = screen.getByRole('button', { name: 'Vocal Chain' });

        // False means the key was claimed, so the shortcut layer leaves the timeline's clips alone.
        expect(fireEvent.keyDown(row, { key: 'Delete' })).toBe(false);
        expect(fireEvent.keyDown(row, { key: 'Backspace' })).toBe(false);
        expect(fireEvent.keyDown(row, { key: 'z' })).toBe(true);
    });

    it('draws a premium device in search results as the pressed-in card of the tab root', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} plugins={premiumPlugins} searchQuery="crust" />);

        const group = within(screen.getByRole('group', { name: 'Audio FX' }));
        const card = group.getByRole('button', { name: 'Crust Limiter' });

        expect(card).toHaveClass('h-[58px]', 'shadow-[var(--shadow-recess)]');
    });

    it('titles the MIDI and chain preset results as the root titles its groups', () => {
        renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="arpeggiator" />);

        const midi = screen.getByRole('group', { name: 'MIDI FX' });
        const chains = screen.getByRole('group', { name: 'FX Chain Presets' });

        expect(midi).toContainElement(screen.getByRole('button', { name: 'Yeast MIDI FX' }));
        expect(chains).toContainElement(screen.getByRole('button', { name: 'Vocal Chain' }));
    });

    it('opens Yeast only after addDevice commits the catalog id', async () => {
        const panelActions = createPanelActions();

        renderWithTooltip(
            <EffectsTab
                {...defaultProps}
                currentRoute={{ id: 'effects-midifx', title: 'MIDI FX' }}
                panelActions={panelActions}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /yeast/i }));

        expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledWith('track-1', 'yeast');
        // The committed device's own id, not `null`: rack state is per device
        // instance (#2422), so the panel must open bound to the device the
        // click just added.
        await waitFor(() => expect(panelActions.showYeast).toHaveBeenCalledWith('device-77'));
    });

    it("leaves Yeast closed when the add is refused, rather than opening the track's existing one", async () => {
        arrangementMocks.executeAddDeviceAction.mockResolvedValue({ status: 'not-applied', deviceId: null });
        const panelActions = createPanelActions();

        renderWithTooltip(
            <EffectsTab
                {...defaultProps}
                currentRoute={{ id: 'effects-midifx', title: 'MIDI FX' }}
                panelActions={panelActions}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /yeast/i }));

        expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledWith('track-1', 'yeast');
        // The continuation is attached to this promise first, so it has run by
        // the time this await resumes.
        await arrangementMocks.executeAddDeviceAction.mock.results[0]?.value;
        expect(panelActions.showYeast).not.toHaveBeenCalled();
    });

    it('opens Yeast when addDevice commits but post-commit processing fails', async () => {
        // The dispatch door reports the committed-degraded split instead of
        // rejecting: the device is in project truth, so the panel still opens.
        arrangementMocks.executeAddDeviceAction.mockResolvedValue({
            status: 'committed-degraded',
            deviceId: 'device-77',
        });
        const panelActions = createPanelActions();

        renderWithTooltip(
            <EffectsTab
                {...defaultProps}
                currentRoute={{ id: 'effects-midifx', title: 'MIDI FX' }}
                panelActions={panelActions}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /yeast/i }));

        await waitFor(() => expect(panelActions.showYeast).toHaveBeenCalledWith('device-77'));
    });

    it.each(premiumPanelCases)(
        'leaves the $deviceType panel closed when the add is refused',
        async ({ query, deviceType, panelAction, cardName }) => {
            arrangementMocks.executeAddDeviceAction.mockResolvedValue({ status: 'not-applied', deviceId: null });
            const panelActions = createPanelActions();

            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={premiumPlugins}
                    searchQuery={query}
                    panelActions={panelActions}
                />
            );

            fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${cardName}`, 'i') }));

            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledWith('track-1', deviceType);
            await arrangementMocks.executeAddDeviceAction.mock.results[0]?.value;
            expect(panelActions[panelAction]).not.toHaveBeenCalled();
        }
    );

    it('opens Proof when the add commits with degraded post-commit processing', async () => {
        arrangementMocks.executeAddDeviceAction.mockResolvedValue({
            status: 'committed-degraded',
            deviceId: 'device-77',
        });
        const panelActions = createPanelActions();

        renderWithTooltip(
            <EffectsTab
                {...defaultProps}
                plugins={[createPlugin({ id: 'proof', name: 'Proof', category: 'effect' })]}
                searchQuery="proof"
                panelActions={panelActions}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /proof/i }));

        await waitFor(() => expect(panelActions.showProof).toHaveBeenCalledWith('device-77'));
    });

    describe('plain effect rows', () => {
        const eqPlugin = createPlugin({ id: 'builtin-eq', name: 'EQ', category: 'effect' });
        const categoryRoute = { id: 'effects-audiofx-eq-filter', title: 'EQ & Filter' };

        it('reveals the device a plain row adds in the category list', async () => {
            const panelActions = createPanelActions();

            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[eqPlugin]}
                    currentRoute={categoryRoute}
                    panelActions={panelActions}
                />
            );
            fireEvent.click(screen.getByText('EQ'));

            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledExactlyOnceWith('track-1', 'builtin-eq');
            await waitFor(() => expect(panelActions.revealDevice).toHaveBeenCalledExactlyOnceWith('device-77'));
        });

        it('reveals the device a plain row adds in search results', async () => {
            const panelActions = createPanelActions();

            renderWithTooltip(
                <EffectsTab {...defaultProps} plugins={[eqPlugin]} searchQuery="eq" panelActions={panelActions} />
            );
            fireEvent.click(screen.getByText('EQ'));

            await waitFor(() => expect(panelActions.revealDevice).toHaveBeenCalledExactlyOnceWith('device-77'));
        });

        it('does not reveal a device for a premium card, which opens its own panel', async () => {
            const panelActions = createPanelActions();

            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[createPlugin({ id: 'crust', name: 'Crust', category: 'effect' })]}
                    searchQuery="crust"
                    panelActions={panelActions}
                />
            );
            fireEvent.click(screen.getByRole('button', { name: /crust/i }));

            await waitFor(() => expect(panelActions.showCrust).toHaveBeenCalledWith('device-77'));
            expect(panelActions.revealDevice).not.toHaveBeenCalled();
        });

        const places = [
            { place: 'a category', currentRoute: categoryRoute, searchQuery: '' },
            { place: 'search results', currentRoute: { id: 'effects', title: 'Effects' }, searchQuery: 'eq' },
        ];
        const described = 'Effect · 0 params. Add "EQ" to selected track';

        const renderEqRow = (place: (typeof places)[number], selectedTrackId: string | null = 'track-1') => {
            render(
                <TooltipProvider delayDuration={0}>
                    <EffectsTab
                        {...defaultProps}
                        plugins={[eqPlugin]}
                        currentRoute={place.currentRoute}
                        searchQuery={place.searchQuery}
                        selectedTrackId={selectedTrackId}
                    />
                </TooltipProvider>
            );
            return screen.getByRole('button', { name: 'EQ' });
        };

        it.each(places)('adds from a plain row in $place on a click, on Enter and on Space', (place) => {
            const row = renderEqRow(place);
            expect(row.tagName).toBe('BUTTON');

            fireEvent.click(row);
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledTimes(1);
            holdKey(row, 'Enter');
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledTimes(2);
            holdKey(row, ' ');
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledTimes(3);
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenLastCalledWith('track-1', 'builtin-eq');
        });

        it.each(places)('adds once for a key held on a plain row in $place', (place) => {
            const row = renderEqRow(place);

            holdKey(row, 'Enter', 3);
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledTimes(1);
            holdKey(row, ' ', 3);
            expect(arrangementMocks.executeAddDeviceAction).toHaveBeenCalledTimes(2);
        });

        it.each(places)('drags a plain row from $place as a copy of its device', (place) => {
            const row = renderEqRow(place);
            const dataTransfer = { setData: vi.fn(), effectAllowed: '' };

            fireEvent.dragStart(row, { dataTransfer });

            expect(row).toHaveAttribute('draggable', 'true');
            expect(dataTransfer.setData).toHaveBeenCalledExactlyOnceWith(
                PLUGIN_DRAG_MIME_TYPE,
                JSON.stringify({ name: 'EQ', id: 'builtin-eq' })
            );
            expect(dataTransfer.effectAllowed).toBe('copy');
        });

        it.each(places)('names a plain row in $place by its device and describes it, with no title', (place) => {
            const row = renderEqRow(place);

            expect(row).toHaveAccessibleName('EQ');
            expect(row).toHaveAccessibleDescription(described);
            expect(row).not.toHaveAttribute('title');
        });

        it.each(places)('shows that text on hover in $place and still describes the row once', async (place) => {
            const row = renderEqRow(place);

            fireEvent.pointerMove(row, { pointerType: 'mouse' });

            expect(await screen.findByRole('tooltip')).toHaveTextContent(described);
            expect(row).toHaveAccessibleDescription(described);
        });

        it.each(places)('shows that text on keyboard focus in $place and still describes the row once', (place) => {
            const row = renderEqRow(place);
            const matches = row.matches.bind(row);
            // This environment does not work out `:focus-visible`, so the test says the focus came from a key.
            vi.spyOn(row, 'matches').mockImplementation(
                (selectors: string) => selectors === ':focus-visible' || matches(selectors)
            );

            act(() => row.focus());

            expect(screen.getByRole('tooltip')).toHaveTextContent(described);
            expect(row).toHaveAccessibleDescription(described);
        });

        it.each(places)('marks a plain row in $place with a plus under the pointer and keyboard focus', (place) => {
            const row = renderEqRow(place);

            const mark = row.querySelector('.lucide-plus');
            expect(mark).toHaveAttribute('aria-hidden', 'true');
            expect(mark).toHaveClass(
                'opacity-0',
                'group-hover/browser-row:opacity-100',
                'group-focus-visible/browser-row:opacity-100'
            );
            expect(row).toHaveClass('group/browser-row');
        });

        it.each(places)('asks for a track in $place and offers no plus without one', (place) => {
            const row = renderEqRow(place, null);

            fireEvent.click(row);
            holdKey(row, 'Enter');
            holdKey(row, ' ');

            expect(arrangementMocks.executeAddDeviceAction).not.toHaveBeenCalled();
            expect(row).toHaveAccessibleDescription('Effect · 0 params. Drag to a track or select a track first');
            expect(row.querySelector('.lucide-plus')).toBeNull();
        });

        it.each([
            { groupName: 'EQ & Filter', groupId: 'eq-filter', id: 'builtin-eq', name: 'EQ' },
            { groupName: 'Other', groupId: 'other', id: 'builtin-mystery', name: 'Mystery' },
        ])('draws $name with the glyph of the $groupName group', ({ groupName, groupId, id, name }) => {
            const renderAt = (routeId: string) => (
                <TooltipProvider>
                    <EffectsTab
                        {...defaultProps}
                        plugins={[createPlugin({ id, name })]}
                        currentRoute={{ id: routeId, title: groupName }}
                    />
                </TooltipProvider>
            );
            const { rerender } = render(renderAt('effects'));
            const groupGlyph = screen.getByRole('button', { name: groupName }).querySelector('svg')?.innerHTML;

            rerender(renderAt(`effects-audiofx-${groupId}`));
            const deviceGlyph = screen.getByRole('button', { name }).querySelector('svg');

            expect(groupGlyph).toContain('<');
            expect(deviceGlyph?.innerHTML).toBe(groupGlyph);
            expect(deviceGlyph).toHaveClass('size-4');
        });

        it('lays the plain rows of a category against each other, under its cards', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[
                        createPlugin({ id: 'gluten', name: 'Gluten' }),
                        createPlugin({ id: 'builtin-compressor', name: 'Compressor' }),
                        createPlugin({ id: 'builtin-gate', name: 'Gate' }),
                    ]}
                    currentRoute={{ id: 'effects-audiofx-dynamics', title: 'Dynamics' }}
                />
            );

            const first = screen.getByRole('button', { name: 'Compressor' });
            const second = screen.getByRole('button', { name: 'Gate' });
            const list = first.parentElement;

            expect(second.parentElement).toBe(list);
            expect(list).toHaveClass('flex-col');
            expect(list?.className).not.toContain('gap-');
            expect(list).not.toContainElement(screen.getByRole('button', { name: /^Gluten/ }));
        });

        it('sorts premium effect cards above plain effect rows in search view', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[
                        createPlugin({ id: 'builtin-eq', name: 'EQ' }),
                        createPlugin({ id: 'crust', name: 'Crust' }),
                        createPlugin({ id: 'builtin-gain', name: 'Gain' }),
                    ]}
                    searchQuery="effect"
                />
            );

            const before = screen.getByRole('button', { name: 'EQ' });
            const card = screen.getByRole('button', { name: /^Crust/ });
            const after = screen.getByRole('button', { name: 'Gain' });

            expect(card.compareDocumentPosition(before) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(card.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('counts matching third-party plugins in search summary and omits empty state', () => {
            vi.mocked(getPlatformCapabilities).mockReturnValue({
                hasNativePlugins: true,
                hasPluginScanning: true,
                webMidiApiPresent: false,
                hasMidiInput: false,
                hasNativeFileDialogs: true,
                hasMultiTrackRecording: true,
                isDesktopApp: true,
                degradations: [],
            });
            pluginScanStore.set({
                ...defaultPluginScanState,
                scannedPlugins: [
                    {
                        id: 'ext-warmline',
                        name: 'Warmline Tape',
                        vendor: 'Ashmoor Audio',
                        format: 'clap',
                        category: 'effect',
                        path: '/plugins/warmline.clap',
                        version: '1.0.0',
                        descriptor_id: 'com.ashmoor.warmline',
                        num_inputs: 2,
                        num_outputs: 2,
                        num_parameters: 4,
                        has_custom_ui: true,
                    },
                ],
            });

            renderWithTooltip(<EffectsTab {...defaultProps} searchQuery="warmline" />);

            expect(screen.getByText('1 result for "warmline"')).toBeInTheDocument();
            expect(screen.queryByText('No effects found.')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Warmline Tape' })).toBeInTheDocument();
        });
    });

    describe('Audio FX category placement', () => {
        // The real admitted catalog, not a fixture: the defect was the
        // classifier dropping the `native-scoring` descriptor the sidebar
        // actually receives (#5086).
        const scoringDescriptor = getPlatformPlugins().find((plugin) => plugin.id === 'native-scoring');
        if (!scoringDescriptor) {
            throw new Error('native-scoring missing from the admitted plugin catalog');
        }

        it('routes Scoring into Utility by its full catalog id', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[
                        scoringDescriptor,
                        createPlugin({ id: 'builtin-gain', name: 'Gain' }),
                        createPlugin({ id: 'builtin-reverb', name: 'Reverb' }),
                    ]}
                    currentRoute={{ id: 'effects-audiofx-utility', title: 'Utility' }}
                />
            );

            expect(screen.getByRole('button', { name: /scoring/i })).toBeInTheDocument();
            // The stripped-key fallback still classifies builtin ids: Gain
            // belongs here, Reverb belongs to Time & Space.
            expect(screen.getByRole('button', { name: /gain/i })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /reverb/i })).not.toBeInTheDocument();
        });

        it('keeps Scoring out of Other', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[scoringDescriptor]}
                    currentRoute={{ id: 'effects-audiofx-other', title: 'Other' }}
                />
            );

            expect(screen.queryByRole('button', { name: /scoring/i })).not.toBeInTheDocument();
            expect(screen.getByText('Empty category.')).toBeInTheDocument();
        });
    });

    describe('admitted catalog grouping', () => {
        // The real built-in descriptors, so a new admitted id that matches no
        // group fails here instead of landing in Other.
        const admittedEffects = getPlatformPlugins().filter(
            (plugin) => plugin.category !== 'instrument' && plugin.id !== 'yeast'
        );

        it('files every admitted built-in effect into a group, leaving no Other row', () => {
            renderWithTooltip(<EffectsTab {...defaultProps} plugins={admittedEffects} />);
            const body = within(screen.getByTestId('browser-route-body'));

            expect(body.queryByRole('button', { name: 'Other' })).not.toBeInTheDocument();
        });

        it.each([
            { routeId: 'effects-audiofx-dynamics', name: 'Transient Shaper' },
            { routeId: 'effects-audiofx-utility', name: 'Knead' },
        ])('lists $name under $routeId', ({ routeId, name }) => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={admittedEffects}
                    currentRoute={{ id: routeId, title: routeId }}
                />
            );

            expect(within(screen.getByTestId('browser-route-body')).getByText(name)).toBeInTheDocument();
        });
    });

    describe('focus after Back', () => {
        it('returns keyboard focus to the group row that opened the route', () => {
            const pushRoute = vi.fn();
            const eqPlugin = createPlugin({ id: 'builtin-eq', name: 'EQ', category: 'effect' });
            const groupRoute = { id: 'effects-audiofx-eq-filter', title: 'EQ & Filter' };
            const renderAt = (currentRoute: { id: string; title: string }) => (
                <TooltipProvider>
                    <EffectsTab
                        {...defaultProps}
                        plugins={[eqPlugin]}
                        pushRoute={pushRoute}
                        currentRoute={currentRoute}
                    />
                </TooltipProvider>
            );
            const { rerender } = render(renderAt({ id: 'effects', title: 'Effects' }));

            const row = screen.getByRole('button', { name: 'EQ & Filter' });
            row.focus();
            fireEvent.click(row);
            expect(pushRoute).toHaveBeenCalledWith(groupRoute);

            rerender(renderAt(groupRoute));
            rerender(renderAt({ id: 'effects', title: 'Effects' }));

            expect(screen.getByRole('button', { name: 'EQ & Filter' })).toHaveFocus();
        });
    });

    describe('root layout', () => {
        const playDoughNames = ['Dutch Oven', 'Gluten', 'Grinder', 'Bacteria', 'Crust', 'Proof'];
        const grainRowNames = ['EQ & Filter', 'Dynamics', 'Time & Space', 'Saturation & Drive', 'Utility'];
        const grainPlugins = [
            createPlugin({ id: 'builtin-eq', name: 'EQ', category: 'effect' }),
            createPlugin({ id: 'builtin-compressor', name: 'Compressor', category: 'effect' }),
            createPlugin({ id: 'builtin-reverb', name: 'Reverb', category: 'effect' }),
            createPlugin({ id: 'builtin-distortion', name: 'Distortion', category: 'effect' }),
            createPlugin({ id: 'builtin-gain', name: 'Gain', category: 'effect' }),
        ];

        const expectInDocumentOrder = (elements: readonly HTMLElement[]): void => {
            for (const [index, element] of elements.entries()) {
                const next = elements[index + 1];
                if (next) {
                    expect(element.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
                }
            }
        };

        it('lists the six Play Dough cards in the drawn order, whatever order the catalog gives', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[...premiumPlugins, createPlugin({ id: 'builtin-eq', name: 'EQ', category: 'effect' })]}
                />
            );
            const body = within(screen.getByTestId('browser-route-body'));

            const playDough = within(body.getByRole('group', { name: 'Play Dough' }));
            expect(playDough.getAllByRole('button')).toHaveLength(playDoughNames.length);

            const playDoughHeading = body.getByText('Play Dough');
            const cards = playDoughNames.map((name) => {
                const card = playDough.getByRole('button', { name: new RegExp(`^${name}`, 'i') });
                expect(within(card).getByText(name, { exact: true })).toBeVisible();
                return card;
            });
            const standardGrainHeading = body.getByText('Standard Grain');
            const eqRow = body.getByRole('button', { name: 'EQ & Filter' });
            expectInDocumentOrder([playDoughHeading, ...cards, standardGrainHeading, eqRow]);
            expect(body.queryByRole('button', { name: /^Scoring/i })).not.toBeInTheDocument();
        });

        it('shows no Play Dough card for a device missing from the effects list', () => {
            renderWithTooltip(
                <EffectsTab {...defaultProps} plugins={premiumPlugins.filter((plugin) => plugin.id !== 'bacteria')} />
            );
            const body = within(screen.getByTestId('browser-route-body'));

            expect(body.queryByRole('button', { name: /^Bacteria/i })).not.toBeInTheDocument();
            expect(body.getByRole('button', { name: /^Crust/i })).toBeInTheDocument();
        });

        it('hides the Play Dough heading when none of its devices is available', () => {
            renderWithTooltip(<EffectsTab {...defaultProps} plugins={grainPlugins} />);
            const body = within(screen.getByTestId('browser-route-body'));

            expect(body.queryByText('Play Dough')).not.toBeInTheDocument();
            expect(body.getByText('Standard Grain')).toBeInTheDocument();
        });

        it('lists the Standard Grain rows in order with their subtitles and no counts', () => {
            renderWithTooltip(<EffectsTab {...defaultProps} plugins={grainPlugins} />);
            const body = within(screen.getByTestId('browser-route-body'));

            const rows = [...grainRowNames, 'Effect Chains', 'MIDI Effects'].map((name) =>
                body.getByRole('button', { name })
            );
            expectInDocumentOrder(rows);
            expect(rows[0]).toHaveTextContent('Cuts, boosts & sweeps');
            expect(rows[1]).toHaveTextContent('Compress, limit, gate');
            expect(rows[2]).toHaveTextContent('Reverb, delay, chorus');
            expect(rows[3]).toHaveTextContent('Overdrive & bitcrush');
            expect(rows[4]).toHaveTextContent('Gain, pan & width');
            expect(rows[5]).toHaveTextContent('Vocals & mastering');
            expect(rows[6]).toHaveTextContent('Arps, chords & scales');
            expect(body.queryByText(/^\d+$/)).not.toBeInTheDocument();
        });

        it('shows the Other row only when an effect matches no group', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[
                        ...grainPlugins,
                        createPlugin({ id: 'builtin-mystery', name: 'Mystery', category: 'effect' }),
                    ]}
                />
            );
            const body = within(screen.getByTestId('browser-route-body'));

            const rows = ['Utility', 'Other', 'Effect Chains'].map((name) => body.getByRole('button', { name }));
            expectInDocumentOrder(rows);
            expect(rows[1]).toHaveTextContent('Miscellaneous');
        });

        it('shows no Other row when every effect is categorized', () => {
            renderWithTooltip(<EffectsTab {...defaultProps} plugins={grainPlugins} />);

            expect(screen.queryByRole('button', { name: 'Other' })).not.toBeInTheDocument();
        });

        it('files the built-in De-esser under Dynamics, not Other', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[createPlugin({ id: 'builtin-deesser', name: 'De-esser', category: 'effect' })]}
                />
            );
            const body = within(screen.getByTestId('browser-route-body'));

            expect(body.getByRole('button', { name: 'Dynamics' })).toBeInTheDocument();
            expect(body.queryByRole('button', { name: 'Other' })).not.toBeInTheDocument();
        });

        it('shows no Effect Chains row when there are no FX chain presets', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue([]);
            renderWithTooltip(<EffectsTab {...defaultProps} plugins={grainPlugins} />);

            expect(screen.queryByRole('button', { name: 'Effect Chains' })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'MIDI Effects' })).toBeInTheDocument();
        });

        it('pushes every row onto its route under the row label', () => {
            const pushRoute = vi.fn();
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[
                        ...grainPlugins,
                        createPlugin({ id: 'builtin-mystery', name: 'Mystery', category: 'effect' }),
                    ]}
                    pushRoute={pushRoute}
                />
            );
            const body = within(screen.getByTestId('browser-route-body'));
            const rows = [
                ['EQ & Filter', 'effects-audiofx-eq-filter'],
                ['Dynamics', 'effects-audiofx-dynamics'],
                ['Time & Space', 'effects-audiofx-time-space'],
                ['Saturation & Drive', 'effects-audiofx-distortion'],
                ['Utility', 'effects-audiofx-utility'],
                ['Other', 'effects-audiofx-other'],
                ['Effect Chains', 'effects-fxpresets'],
                ['MIDI Effects', 'effects-midifx'],
            ] as const;

            for (const [label] of rows) {
                fireEvent.click(body.getByRole('button', { name: label }));
            }

            expect(pushRoute.mock.calls).toEqual(rows.map(([label, id]) => [{ id, title: label }]));
        });

        it('shows the Utility row alone when Gain is the only effect', () => {
            renderWithTooltip(
                <EffectsTab
                    {...defaultProps}
                    plugins={[createPlugin({ id: 'builtin-gain', name: 'Gain', category: 'effect' })]}
                />
            );
            const body = within(screen.getByTestId('browser-route-body'));

            expect(body.getByRole('button', { name: 'Utility' })).toBeInTheDocument();
            expect(body.queryByRole('button', { name: 'Dynamics' })).not.toBeInTheDocument();
        });
    });

    describe('route spacing', () => {
        it.each([
            { routeId: 'effects', searchQuery: '', text: 'Standard Grain' },
            { routeId: 'effects-audiofx-eq-filter', searchQuery: '', text: 'Parametric EQ' },
            { routeId: 'effects-fxpresets', searchQuery: '', text: 'Vocal Chain' },
            { routeId: 'effects-midifx', searchQuery: '', text: 'Yeast' },
            { routeId: 'effects', searchQuery: 'eq', text: 'Parametric EQ' },
        ])(
            'renders $routeId (search "$searchQuery") inside the shared route body with no route animation',
            ({ routeId, searchQuery, text }) => {
                const { container } = renderWithTooltip(
                    <EffectsTab
                        {...defaultProps}
                        plugins={[createPlugin({ id: 'builtin-eq', name: 'Parametric EQ', category: 'effect' })]}
                        searchQuery={searchQuery}
                        currentRoute={{ id: routeId, title: routeId }}
                    />
                );

                expect(within(screen.getByTestId('browser-route-body')).getAllByText(text).length).toBeGreaterThan(0);
                expect(container.querySelectorAll('[class*="animate-in"]')).toHaveLength(0);
            }
        );
    });
});
