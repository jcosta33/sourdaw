import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import {
    type FactoryPresetMock,
    arrangementMocks,
    notificationMocks,
    loggerMocks,
    toasterMocks,
    commandMocks,
    injectedWithheldDeviceTypes,
    renderWithTooltip,
    makePanelActions,
    mockTrack,
    mockPreview,
    mockRoute,
    setupInstrumentsTabMocks,
} from '../../../../__tests__/InstrumentsTabTestFixtures';

import { TooltipProvider } from '#/components/ui/tooltip';
import { ConfirmDialog } from '#/infra/dialogService/ConfirmDialog';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { InstrumentsTab } from '../InstrumentsTab';

vi.mock('#/modules/Arrangement/useCases', () => ({
    getFactoryPresets: arrangementMocks.getFactoryPresets,
    getUserPresets: arrangementMocks.getUserPresets,
    saveCurrentAsPreset: arrangementMocks.saveCurrentAsPreset,
    deleteUserPreset: arrangementMocks.deleteUserPreset,
    compileLoadPresetActions: arrangementMocks.compileLoadPresetActions,
    executeAddDeviceAction: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppAction: vi.fn(),
    executeUserAppAction: commandMocks.executeUserAppAction,
    executeAppActionBatch: commandMocks.executeAppActionBatch,
    pushUndoEntry: vi.fn(),
}));

vi.mock('#/modules/Toaster/useCases', () => ({
    compileToasterTrackStackActions: toasterMocks.compileToasterTrackStackActions,
}));

describe('InstrumentsTab', () => {
    setupInstrumentsTabMocks();

    it('loads an instrument preset through the compiled action instead of directly mutating the selected track', () => {
        const preset = {
            id: 'pad-1',
            name: 'Glass Pad',
            category: 'pad',
            description: '',
            trackKind: 'audio',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: { cutoff: 0.6 } }],
            tags: [],
            author: 'test',
            isFactory: true,
        };
        const action = { type: 'loadPreset', payload: { presetId: preset.id, trackId: mockTrack.id } } as const;
        arrangementMocks.getFactoryPresets.mockReturnValue([preset]);
        arrangementMocks.compileLoadPresetActions.mockReturnValue({
            actions: [action],
            deviceIds: ['preset-device-1'],
            groupLabel: 'Load preset',
            trackId: mockTrack.id,
        });

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery="glass"
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        fireEvent.click(screen.getByText('Glass Pad'));

        expect(arrangementMocks.compileLoadPresetActions).toHaveBeenCalledWith({
            presetId: preset.id,
            trackId: mockTrack.id,
        });
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith(action);
    });

    it('logs the rejection before notifying when the instrument preset load fails', async () => {
        const preset = {
            id: 'pad-1',
            name: 'Glass Pad',
            category: 'pad',
            description: '',
            trackKind: 'audio',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: { cutoff: 0.6 } }],
            tags: [],
            author: 'test',
            isFactory: true,
        };
        const action = { type: 'loadPreset', payload: { presetId: preset.id, trackId: mockTrack.id } } as const;
        arrangementMocks.getFactoryPresets.mockReturnValue([preset]);
        arrangementMocks.compileLoadPresetActions.mockReturnValue({
            actions: [action],
            deviceIds: ['preset-device-1'],
            groupLabel: 'Load preset',
            trackId: mockTrack.id,
        });
        commandMocks.executeUserAppAction.mockRejectedValue(new Error('repair required'));

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery="glass"
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        fireEvent.click(screen.getByText('Glass Pad'));

        await waitFor(() =>
            expect(loggerMocks.warn).toHaveBeenCalledWith(
                'executePresetLoad failed for instrument preset:',
                expect.any(Error)
            )
        );
        expect(notificationMocks.notifyUser).toHaveBeenCalledWith(
            'Preset project changes require runtime retry or repair.',
            'error'
        );
    });

    it('opens the Levain device panel after the catalog action commits (showLevain receives the app-owned device id)', async () => {
        const showLevain = vi.fn();
        arrangementMocks.compileLoadPresetActions.mockReturnValue({
            actions: [{ type: 'loadPreset', payload: { presetId: 'levain-default', trackId: 'levain-track-1' } }],
            deviceIds: ['levain-device-9'],
            groupLabel: 'Load preset',
            trackId: 'levain-track-1',
        });
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions({ showLevain })}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /^Levain/ }));

        // Regression guard (#716 wave-2): the handler must forward the created
        // device's id, not null. Passing null left the Levain bottom panel
        // unmounted — the card created a track but never opened its panel, unlike
        // every other instrument card.
        await waitFor(() => expect(showLevain).toHaveBeenCalledWith('levain-device-9'));
    });

    it('creates Toaster through one compiled action batch before opening its panel', async () => {
        const showToaster = vi.fn();
        const actions = [
            { type: 'addTrack', payload: { id: 'toaster-parent', name: 'Toaster Kit', kind: 'folder' } },
            { type: 'loadPreset', payload: { presetId: 'toaster-default', trackId: 'toaster-parent' } },
        ] as const;
        toasterMocks.compileToasterTrackStackActions.mockReturnValue({
            actions,
            deviceIds: ['toaster-device-1'],
            groupLabel: 'Create Toaster Kit',
            trackId: 'toaster-parent',
        });
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions({ showToaster })}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: /^Toaster/ }));

        await waitFor(() =>
            expect(commandMocks.executeAppActionBatch).toHaveBeenCalledWith(
                actions,
                expect.objectContaining({ groupLabel: 'Create Toaster Kit' })
            )
        );
        expect(showToaster).toHaveBeenCalledWith('toaster-device-1');
    });

    it('explains why a preserved preset with a withheld device cannot load', () => {
        injectedWithheldDeviceTypes.add('test-withheld-device');
        const preset = {
            id: 'withheld-preset',
            name: 'Withheld preset',
            category: 'keys',
            description: '',
            trackKind: 'audio',
            devices: [{ type: 'test-withheld-device', name: 'Withheld test device', parameterValues: {} }],
            tags: [],
            author: 'user',
            isFactory: false,
        };
        arrangementMocks.getUserPresets.mockReturnValue([preset]);
        arrangementMocks.compileLoadPresetActions.mockReturnValue(null);

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery="withheld"
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        fireEvent.click(screen.getByText('Withheld preset'));

        expect(notificationMocks.notifyUser).toHaveBeenCalledWith(
            'Preset contains withheld device "test-withheld-device" and cannot be loaded in this build.',
            'error'
        );
    });

    it('waits for composition to finish before saving a preset with Enter', () => {
        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: 'Save as Preset: "Track 1"' }));
        const input = screen.getByPlaceholderText('Preset name…');
        fireEvent.change(input, { target: { value: 'New preset' } });
        fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
        expect(arrangementMocks.saveCurrentAsPreset).not.toHaveBeenCalled();
        expect(screen.getByDisplayValue('New preset')).toBeInTheDocument();

        fireEvent.keyDown(input, { key: 'Enter' });
        expect(arrangementMocks.saveCurrentAsPreset).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ name: 'New preset', trackKind: 'audio', devices: [] })
        );
    });

    it('keeps the save form open when a withheld preset is rejected', () => {
        arrangementMocks.saveCurrentAsPreset.mockReturnValue(null);
        const selectedTrack = {
            ...mockTrack,
            devices: [{ type: 'test-withheld-device', name: 'Withheld test device', parameterValues: {} }],
        };

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={selectedTrack.id}
                searchQuery=""
                selectedTrack={selectedTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );

        fireEvent.click(screen.getByRole('button', { name: 'Save as Preset: "Track 1"' }));
        fireEvent.change(screen.getByPlaceholderText('Preset name…'), { target: { value: 'Withheld preset' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        expect(screen.getByDisplayValue('Withheld preset')).toBeInTheDocument();
    });

    it('refreshes the User Library count and saved preset row after saving without changing the search query', () => {
        const userPresets: FactoryPresetMock[] = [];
        arrangementMocks.getUserPresets.mockReturnValue(userPresets);
        arrangementMocks.saveCurrentAsPreset.mockImplementation(
            (input: { name: string; category: string; trackKind: string; devices: FactoryPresetMock['devices'] }) => {
                const savedPreset: FactoryPresetMock = {
                    id: 'saved-preset',
                    name: input.name,
                    category: input.category,
                    description: '',
                    trackKind: input.trackKind,
                    devices: input.devices,
                    tags: [],
                    author: 'user',
                    isFactory: false,
                };
                userPresets.push(savedPreset);
                return savedPreset;
            }
        );

        const { rerender } = renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
            />
        );
        expect(screen.getByText('0 saved')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Save as Preset: "Track 1"' }));
        fireEvent.change(screen.getByPlaceholderText('Preset name…'), { target: { value: 'Saved Synth' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        expect(screen.getByText('1 saved')).toBeInTheDocument();
        rerender(
            <TooltipProvider>
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-user', title: 'My Presets' }}
                    pushRoute={vi.fn()}
                />
            </TooltipProvider>
        );
        expect(screen.getByText('Saved Synth')).toBeInTheDocument();
    });

    it('refreshes the User Library after deleting a user preset without changing the search query', async () => {
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        const userPresets: FactoryPresetMock[] = [
            {
                id: 'stored-preset',
                name: 'Stored Preset',
                category: 'synth',
                description: '',
                trackKind: 'audio',
                devices: [],
                tags: [],
                author: 'user',
                isFactory: false,
            },
        ];
        arrangementMocks.getUserPresets.mockReturnValue(userPresets);
        arrangementMocks.deleteUserPreset.mockImplementation((presetId: string) => {
            const index = userPresets.findIndex((preset) => preset.id === presetId);
            if (index !== -1) {
                userPresets.splice(index, 1);
            }
        });

        renderWithTooltip(
            <>
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-user', title: 'My Presets' }}
                    pushRoute={vi.fn()}
                />
                <ConfirmDialog />
            </>
        );
        expect(screen.getByText('Stored Preset')).toBeInTheDocument();

        fireEvent.contextMenu(screen.getByText('Stored Preset'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
        const question = await screen.findByRole('dialog', { name: 'Delete "Stored Preset"?' });
        expect(arrangementMocks.deleteUserPreset).not.toHaveBeenCalled();
        fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));

        await waitFor(() => expect(screen.queryByText('Stored Preset')).not.toBeInTheDocument());
        expect(arrangementMocks.deleteUserPreset).toHaveBeenCalledExactlyOnceWith('stored-preset');
        expect(screen.getByText('No presets in this category.')).toBeInTheDocument();
    });

});
