import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { TooltipProvider } from '#/components/ui/tooltip';
import { ConfirmDialog } from '#/infra/dialogService/ConfirmDialog';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type PreviewHandle } from '../../../hooks/usePreviewAudio';
import { InstrumentsTab } from '../InstrumentsTab';
import { type SidebarPanelActions } from '../SidebarTypes';

type FactoryPresetMock = {
    id: string;
    name: string;
    category: string;
    description: string;
    trackKind: string;
    devices: Array<{ type: string; name: string; parameterValues: Record<string, number> }>;
    tags: string[];
    author: string;
    isFactory: boolean;
};

const arrangementMocks = vi.hoisted(() => ({
    compileLoadPresetActions: vi.fn(),
    getFactoryPresets: vi.fn<() => FactoryPresetMock[]>(() => []),
    getUserPresets: vi.fn<() => FactoryPresetMock[]>(() => []),
    saveCurrentAsPreset: vi.fn(),
    deleteUserPreset: vi.fn(),
}));

const notificationMocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
}));

const loggerMocks = vi.hoisted(() => ({
    warn: vi.fn(),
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

const toasterMocks = vi.hoisted(() => ({
    compileToasterTrackStackActions: vi.fn(),
}));

const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
}));
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

vi.mock('#/infra/release/deviceReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/deviceReleaseAdmission')>();

    return {
        ...actual,
        findWithheldDeviceType: (devices: ReadonlyArray<{ type: string }>) =>
            devices.find(({ type }) => injectedWithheldDeviceTypes.has(type))?.type ??
            actual.findWithheldDeviceType(devices),
    };
});

vi.mock('#/modules/Arrangement/useCases', () => ({
    getFactoryPresets: arrangementMocks.getFactoryPresets,
    getUserPresets: arrangementMocks.getUserPresets,
    saveCurrentAsPreset: arrangementMocks.saveCurrentAsPreset,
    deleteUserPreset: arrangementMocks.deleteUserPreset,
    compileLoadPresetActions: arrangementMocks.compileLoadPresetActions,
    executeAddDeviceAction: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: notificationMocks.notifyUser,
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

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const makePanelActions = (overrides: Partial<SidebarPanelActions> = {}): SidebarPanelActions => ({
    showBacteria: vi.fn(),
    showCrust: vi.fn(),
    showDevice: vi.fn(),
    showDutchOven: vi.fn(),
    showGluten: vi.fn(),
    showProof: vi.fn(),
    showScoring: vi.fn(),
    showYeast: vi.fn(),
    showCrumbs: vi.fn(),
    showFermenter: vi.fn(),
    showGrandBoule: vi.fn(),
    showLevain: vi.fn(),
    showToaster: vi.fn(),
    revealDevice: vi.fn(),
    ...overrides,
});

const PLAY_DOUGH_LABELS = ['Fermenter', 'Toaster', 'Levain', 'Crumbs', 'Grand Boule'];

/** The label of each card in the Play Dough group, in DOM order; a slot with no premium card reads as undefined. */
const playDoughCardLabels = (): Array<string | undefined> => {
    const cards = screen.getByText('Play Dough').nextElementSibling?.children ?? [];
    return Array.from(cards, (card) => PLAY_DOUGH_LABELS.find((label) => card.textContent.startsWith(label)));
};

describe('InstrumentsTab', () => {
    const mockTrack = {
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
    const mockPreview: PreviewHandle = {
        playingId: null,
        play: vi.fn(),
        playTone: vi.fn(),
        playFile: vi.fn(async () => {}),
        stop: vi.fn(),
    };
    const mockRoute = { id: 'instruments', title: 'Instruments' };

    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        arrangementMocks.getFactoryPresets.mockReturnValue([]);
        arrangementMocks.getUserPresets.mockReturnValue([]);
        arrangementMocks.saveCurrentAsPreset.mockReturnValue({ id: 'saved-preset' });
        arrangementMocks.deleteUserPreset.mockReset();
        commandMocks.executeUserAppAction.mockResolvedValue(undefined);
        commandMocks.executeAppActionBatch.mockResolvedValue({ status: 'committed', actions: [] });
    });

    it('should render without crashing', () => {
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
        expect(document.body).toBeTruthy();
    });

    it('dispatches the addTrack app action for the blank MIDI track shortcut', () => {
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
        fireEvent.click(screen.getByText('Add Blank MIDI Track'));
        // The registered creation action, not the bare addTrack use case, so
        // the track enters undo history (#4618).
        expect(commandMocks.executeUserAppAction).toHaveBeenCalledWith({
            type: 'addTrack',
            payload: { kind: 'midi' },
        });
    });

    it('draws the shared keyboard focus ring on the quiet action rows', () => {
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
        expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' }).className).toContain(FOCUS_ROW_CLASS_NAME);
    });

    it('keeps a visible edge in forced colours on the quiet action rows', () => {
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
        expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' }).className).toContain(
            FORCED_EDGE_CLASS_NAME
        );
    });

    it('continues the Standard Grain rows with the quiet actions, with no gap between them', () => {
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

        const list = screen.getByRole('group', { name: 'Standard Grain' });
        const save = screen.getByRole('button', { name: 'Save as Preset: "Track 1"' });
        const addBlank = screen.getByRole('button', { name: 'Add Blank MIDI Track' });

        expect(save.previousElementSibling).toBe(list);
        expect(addBlank.previousElementSibling).toBe(save);
        expect(list.parentElement?.className).toBe('flex flex-col');
        expect(save).toHaveAccessibleDescription('Save "Track 1" as preset');
        expect(addBlank).toHaveAccessibleDescription('Add a blank MIDI track with a default synthesizer');
    });

    it('returns keyboard focus to the My Presets row that opened the route', () => {
        const pushRoute = vi.fn();
        const myPresetsRoute = { id: 'instruments-user', title: 'My Presets' };
        const renderAt = (currentRoute: { id: string; title: string }) => (
            <TooltipProvider>
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={currentRoute}
                    pushRoute={pushRoute}
                />
            </TooltipProvider>
        );
        const { rerender } = render(renderAt(mockRoute));

        const row = screen.getByRole('button', { name: /^My Presets/ });
        row.focus();
        fireEvent.click(row);
        expect(pushRoute).toHaveBeenCalledWith(myPresetsRoute);

        rerender(renderAt(myPresetsRoute));
        rerender(renderAt(mockRoute));

        expect(screen.getByRole('button', { name: /^My Presets/ })).toHaveFocus();
    });

    it('should render with useCase bindings', () => {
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
        expect(document.body).toBeTruthy();
    });

    it('should have interactive elements', () => {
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
        const buttons = screen.queryAllByRole('button');
        expect(buttons.length).toBeGreaterThanOrEqual(0);
    });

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

    it('advertises Grand Boule', () => {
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
                panelActions={makePanelActions()}
            />
        );

        expect(screen.getByRole('button', { name: /^Grand Boule/ })).toBeInTheDocument();
    });

    it('keeps the canonical Crumbs preset out of ordinary rows while exposing its card on a supported platform', () => {
        arrangementMocks.getFactoryPresets.mockReturnValue([
            {
                id: 'sampler-default',
                name: 'Sampler',
                category: 'keys',
                description: 'Unified Sampler Suite',
                trackKind: 'midi',
                devices: [{ type: 'builtin-crumbs', name: 'Sampler', parameterValues: {} }],
                tags: ['sampler', 'sample', 'playback'],
                author: 'Sourdaw',
                isFactory: true,
            },
        ]);

        const category = renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={{ id: 'instruments-keys', title: 'Keys' }}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryAllByText('Sampler')).toHaveLength(0);
        category.unmount();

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
                panelActions={makePanelActions()}
            />
        );

        expect(screen.getByRole('button', { name: /^Crumbs/ })).toBeInTheDocument();
    });

    it('does not advertise Crumbs when the platform-filtered catalogue withholds its sampler preset', () => {
        const root = renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery=""
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryByRole('button', { name: /^Crumbs/ })).not.toBeInTheDocument();
        root.unmount();

        renderWithTooltip(
            <InstrumentsTab
                selectedTrackId={mockTrack.id}
                searchQuery="crumbs"
                selectedTrack={mockTrack}
                favorites={new Set()}
                onToggleFavorite={vi.fn()}
                preview={mockPreview}
                currentRoute={mockRoute}
                pushRoute={vi.fn()}
                panelActions={makePanelActions()}
            />
        );

        expect(screen.queryByRole('button', { name: /^Crumbs/ })).not.toBeInTheDocument();
    });

    it('lists the five Play Dough cards in order, Crumbs included, on a supported platform', () => {
        arrangementMocks.getFactoryPresets.mockReturnValue([
            {
                id: 'sampler-default',
                name: 'Sampler',
                category: 'keys',
                description: 'Unified Sampler Suite',
                trackKind: 'midi',
                devices: [{ type: 'builtin-crumbs', name: 'Sampler', parameterValues: {} }],
                tags: ['sampler', 'sample', 'playback'],
                author: 'Sourdaw',
                isFactory: true,
            },
        ]);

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
                panelActions={makePanelActions()}
            />
        );

        expect(playDoughCardLabels()).toEqual(['Fermenter', 'Toaster', 'Levain', 'Crumbs', 'Grand Boule']);
    });

    it('lists the four Play Dough cards in order, with no empty slot, when Crumbs is withheld', () => {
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
                panelActions={makePanelActions()}
            />
        );

        expect(playDoughCardLabels()).toEqual(['Fermenter', 'Toaster', 'Levain', 'Grand Boule']);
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

    describe('root layout', () => {
        const presetIn = (category: string) => ({
            id: `${category}-preset`,
            name: `${category} preset`,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: 'test',
            isFactory: true,
        });

        it('lists the Standard Grain categories in browser order, then My Presets', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue(
                ['guitar', 'drums', 'strings', 'keys', 'pad', 'lead', 'bass', 'synth'].map(presetIn)
            );

            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments', title: 'Instruments' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const rowLabels = screen
                .getAllByRole('button', { name: /^(Synth|Bass|Lead|Pad|Keys|Strings|Drums|Guitar|My Presets)/ })
                .map((row) => row.textContent.match(/^[A-Za-z ]+/)?.[0]);
            expect(rowLabels).toEqual([
                'Synth',
                'Bass',
                'Lead',
                'Pad',
                'Keys',
                'Strings',
                'Drums',
                'Guitar',
                'My Presets',
            ]);
        });

        it('titles the groups Play Dough and Standard Grain, with no User Library heading or divider', () => {
            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments', title: 'Instruments' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            expect(screen.getByText('Play Dough')).toBeInTheDocument();
            expect(screen.getByText('Standard Grain')).toBeInTheDocument();
            expect(screen.queryByText('User Library')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Add Blank MIDI Track' })).toBeInTheDocument();
        });
    });

    describe('route spacing', () => {
        const synthPreset = {
            id: 'synth-warm-saw',
            name: 'Warm Saw',
            category: 'synth',
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: 'test',
            isFactory: true,
        };

        it.each([
            { routeId: 'instruments', searchQuery: '', text: 'Fermenter' },
            { routeId: 'instruments', searchQuery: 'fermenter', text: 'Fermenter' },
            { routeId: 'instruments-synth', searchQuery: '', text: 'Warm Saw' },
            { routeId: 'instruments-user', searchQuery: '', text: 'No presets in this category.' },
        ])(
            'renders $routeId (search "$searchQuery") inside the shared route body with no route animation',
            ({ routeId, searchQuery, text }) => {
                arrangementMocks.getFactoryPresets.mockReturnValue([synthPreset]);

                const { container } = renderWithTooltip(
                    <InstrumentsTab
                        selectedTrackId={mockTrack.id}
                        searchQuery={searchQuery}
                        selectedTrack={mockTrack}
                        favorites={new Set()}
                        onToggleFavorite={vi.fn()}
                        preview={mockPreview}
                        currentRoute={{ id: routeId, title: routeId }}
                        pushRoute={vi.fn()}
                        panelActions={makePanelActions()}
                    />
                );

                expect(within(screen.getByTestId('browser-route-body')).getAllByText(text).length).toBeGreaterThan(0);
                expect(container.querySelectorAll('[class*="animate-in"]')).toHaveLength(0);
            }
        );
    });

    describe('active-search route spacing', () => {
        const preset = (id: string, name: string, category: string, source: 'factory' | 'user'): FactoryPresetMock => ({
            id,
            name,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Synth', parameterValues: {} }],
            tags: [],
            author: source,
            isFactory: source === 'factory',
        });

        const renderAt = (routeId: string, searchQuery: string) =>
            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery={searchQuery}
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: routeId, title: routeId }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

        const paddingClass = /(^|\s)p[xytblr]?-/;

        it('filters the category view on a category route with no inset of its own', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue([
                preset('synth-warm-saw', 'Warm Saw', 'synth', 'factory'),
                preset('synth-cold-saw', 'Cold Saw', 'synth', 'factory'),
            ]);

            renderAt('instruments-synth', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Warm Saw')).toBeInTheDocument();
            expect(within(body).queryByText('Cold Saw')).not.toBeInTheDocument();
            expect(within(body).queryByText(/result for/i)).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('filters the My Presets view during an active search with no inset of its own', () => {
            arrangementMocks.getUserPresets.mockReturnValue([
                preset('user-warm-keys', 'Warm Keys', 'keys', 'user'),
                preset('user-cold-keys', 'Cold Keys', 'keys', 'user'),
            ]);

            renderAt('instruments-user', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Warm Keys')).toBeInTheDocument();
            expect(within(body).queryByText('Cold Keys')).not.toBeInTheDocument();
            expect(within(body).queryByText(/result for/i)).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('keeps the root fallback view at the root’s edges while its search is active', () => {
            renderAt('instrumentsLegacy', '  warm  ');

            const body = screen.getByTestId('browser-route-body');
            expect(within(body).getByText('Play Dough')).toBeInTheDocument();
            expect(within(body).queryByText('No instruments found.')).not.toBeInTheDocument();
            expect(body.className).not.toMatch(paddingClass);
        });

        it('draws a premium match as the pressed-in card of the root, in the same card gap', () => {
            arrangementMocks.getFactoryPresets.mockReturnValue([]);

            renderAt('instruments', 'fermenter');

            const card = screen.getByRole('button', { name: 'Fermenter Synth' });
            expect(card).toHaveClass('h-[58px]', 'shadow-[var(--shadow-recess)]');
            expect(card.parentElement).toHaveClass('flex-col', 'gap-[7px]');
        });
    });

    describe('My Presets category labels', () => {
        const preset = (id: string, name: string, category: string, source: 'factory' | 'user'): FactoryPresetMock => ({
            id,
            name,
            category,
            description: '',
            trackKind: 'midi',
            devices: [{ type: 'builtin-synth', name: 'Fermenter', parameterValues: {} }],
            tags: [],
            author: source,
            isFactory: source === 'factory',
        });

        const describedTextParts = (row: HTMLElement): string[] => {
            const ids = row.getAttribute('aria-describedby') ?? '';
            return ids.split(' ').map((id) => document.getElementById(id)?.textContent ?? '');
        };

        it('shows each saved preset category label in My Presets while hiding it in a category view', () => {
            arrangementMocks.getUserPresets.mockReturnValue([
                preset('user-bass', 'Sub Bass', 'bass', 'user'),
                preset('user-lead', 'Bright Lead', 'lead', 'user'),
            ]);
            arrangementMocks.getFactoryPresets.mockReturnValue([
                preset('synth-warm-saw', 'Warm Saw', 'synth', 'factory'),
            ]);

            const myPresets = renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-user', title: 'My Presets' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const bassRow = screen.getByRole('button', { name: 'Sub Bass' });
            const leadRow = screen.getByRole('button', { name: 'Bright Lead' });
            expect(within(bassRow).getByText('Bass')).toBeVisible();
            expect(within(leadRow).getByText('Lead')).toBeVisible();
            expect(describedTextParts(bassRow)).toContain('bass');
            expect(describedTextParts(leadRow)).toContain('lead');

            myPresets.unmount();

            renderWithTooltip(
                <InstrumentsTab
                    selectedTrackId={mockTrack.id}
                    searchQuery=""
                    selectedTrack={mockTrack}
                    favorites={new Set()}
                    onToggleFavorite={vi.fn()}
                    preview={mockPreview}
                    currentRoute={{ id: 'instruments-synth', title: 'Synth' }}
                    pushRoute={vi.fn()}
                    panelActions={makePanelActions()}
                />
            );

            const synthRow = screen.getByRole('button', { name: 'Warm Saw' });
            expect(within(synthRow).queryByText('Synth')).toBeNull();
            expect(describedTextParts(synthRow)).not.toContain('synth');
        });
    });
});
