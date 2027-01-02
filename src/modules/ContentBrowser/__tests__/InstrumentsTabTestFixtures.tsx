import { render, screen } from '@testing-library/react';
import { beforeEach, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { type PreviewHandle } from '../presentations/hooks/usePreviewAudio';
import { type SidebarPanelActions } from '../presentations/views/Sidebar/SidebarTypes';

export type FactoryPresetMock = {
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

export const arrangementMocks = vi.hoisted(() => ({
    compileLoadPresetActions: vi.fn(),
    getFactoryPresets: vi.fn<() => FactoryPresetMock[]>(() => []),
    getUserPresets: vi.fn<() => FactoryPresetMock[]>(() => []),
    saveCurrentAsPreset: vi.fn(),
    deleteUserPreset: vi.fn(),
}));

export const notificationMocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
}));

export const loggerMocks = vi.hoisted(() => ({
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

export const toasterMocks = vi.hoisted(() => ({
    compileToasterTrackStackActions: vi.fn(),
}));

export const commandMocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
}));
export const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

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

export const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

export const makePanelActions = (overrides: Partial<SidebarPanelActions> = {}): SidebarPanelActions => ({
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
export const playDoughCardLabels = (): Array<string | undefined> => {
    const cards = screen.getByText('Play Dough').nextElementSibling?.children ?? [];
    return Array.from(cards, (card) => PLAY_DOUGH_LABELS.find((label) => card.textContent.startsWith(label)));
};


export const mockTrack = {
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
export const mockPreview: PreviewHandle = {
    playingId: null,
    play: vi.fn(),
    playTone: vi.fn(),
    playFile: vi.fn(async () => {}),
    stop: vi.fn(),
};
export const mockRoute = { id: 'instruments', title: 'Instruments' };


export const setupInstrumentsTabMocks = (): void => {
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

};
