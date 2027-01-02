import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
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
});
