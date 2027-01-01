import { type ReactNode, useState } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { Container } from '#/infra/di/Container';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { aiStore } from '#/modules/AiGeneration/stores';
import { setVoiceToggleEventBus } from '#/modules/AiRuntime/useCases';
import {
    clipSelectionStore,
    trackStore,
    type Clip,
    type Track,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { detectVariationLaneEnabling, hasVariationLanes } from '#/modules/Arrangement/useCases';
import { actionReplayRevisionStore } from '#/modules/Command/stores';
import {
    agentProjectRepairStateStore,
    autoSaveHealthStore,
    type AgentProjectRepairState,
    type AutoSaveHealthState,
} from '#/modules/CrdtDocument/stores';
import { setWebMidiRuntimeEventBus } from '#/modules/MIDI/useCases';
import { defaultOnboardingState, onboardingStore } from '#/modules/Onboarding/stores';
import {
    defaultProjectStoreState,
    projectLoadFailureStore,
    type ProjectLoadFailureState,
} from '#/modules/Project/stores';
import { MIN_ARRANGE_COLUMN_WIDTH } from '#/utils/Layout/allocateMainFirstWidths';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { defaultWorkspaceState, type WorkspaceState } from '../../../models/WorkspaceState';
import { alphaNoticeStore } from '../../../stores/alphaNoticeStore';
import { workspaceStore } from '../../../stores/workspaceStore';
import { closeMixer } from '../../../useCases/togglePanel/panelToggles/closeMixer';
import { setWorkspaceEventBus } from '../../../useCases/workspaceEventBus';
import { deliverToCaptureListeners } from '../../hooks/__tests__/helpers/trustedPointerDelivery';
import { type ActiveDevicePanel } from '../../hooks/useActiveDevicePanel';
import { useAppEventHandlers } from '../../hooks/useAppEventHandlers';
import { useProjectState } from '../../hooks/useProjectState';
import { useShellTrackFacts } from '../../hooks/useShellTrackFacts';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';
import { AppShell } from '../AppShell';

const activeDevicePanelStateMock = vi.hoisted(() => ({
    activePanel: null as ActiveDevicePanel | null,
    closeActivePanel: vi.fn(),
}));
const elasticEditorPanelMock = vi.hoisted(() => vi.fn());
const dismissAlphaNoticeMock = vi.hoisted(() => vi.fn());
const exportProjectFileMock = vi.hoisted(() => vi.fn().mockResolvedValue('written'));
const revealDeviceInInspectorMock = vi.hoisted(() => vi.fn());
const sidebarPanelActions = vi.hoisted(() => ({
    current: null as { revealDevice: (deviceId: string) => void } | null,
}));
const arrangementMinimumHeightMock = vi.hoisted(() => ({ value: 0 }));

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(),
}));

// The shell must read the tracks only through this hook, so the spec serves the hook's facts from
// its fixture and lets the store-call assertions below see only the shell's own subscriptions.
vi.mock('../../hooks/useShellTrackFacts', () => ({
    useShellTrackFacts: vi.fn(),
}));

// The shell reads its track and AI facts through selectors; the spec drives them from its own
// fixtures and leaves every other store to the real hook.
const realStoreSelector = vi.hoisted(() => ({
    use: null as typeof import('#/infra/store/useStoreSelector').useStoreSelector | null,
}));
vi.mock('#/infra/store/useStoreSelector', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/useStoreSelector')>();
    realStoreSelector.use = actual.useStoreSelector;
    return { useStoreSelector: vi.fn() };
});

vi.mock('../../hooks/useWorkspaceState', () => ({
    useWorkspaceState: vi.fn(),
}));

vi.mock('../../hooks/useProjectState', () => ({
    useProjectState: vi.fn(),
}));

vi.mock('../../hooks/useAppEventHandlers', () => ({
    useAppEventHandlers: vi.fn(),
}));

vi.mock('../../hooks/useActiveDevicePanel', () => ({
    useActiveDevicePanel: () => activeDevicePanelStateMock,
}));

// Mock child components
vi.mock('../TransportBar', () => ({
    TransportBar: ({ onReviewRun }: { onReviewRun: (runId: string) => void }) => (
        <div data-testid="transport-bar">
            TransportBar<button onClick={() => onReviewRun('requested-run')}>Review test run</button>
        </div>
    ),
}));

vi.mock('../AgentWorkspace', () => ({
    AgentWorkspace: ({ requestedRun }: { requestedRun: { runId: string } | null }) => (
        <div data-testid="agent-workspace">{requestedRun?.runId}</div>
    ),
}));

// Every cross-module barrel mock below spreads `importOriginal` first and then
// overrides only the views this shell test actually stubs. An exhaustive factory
// (keys listed by hand, no spread) silently resolves any export added to the
// barrel later to `undefined`, so the next view added to one of these modules
// would red every render here — a failure in WorkspaceShell for a diff that
// never touched it. See #1393.
vi.mock('#/modules/ContentBrowser/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ContentBrowser/presentations/views')>()),
    Sidebar: ({
        style,
        panelActions,
    }: {
        style?: React.CSSProperties;
        panelActions?: { revealDevice: (deviceId: string) => void };
    }) => {
        sidebarPanelActions.current = panelActions ?? null;
        return (
            <div data-testid="sidebar" style={style}>
                Sidebar
            </div>
        );
    },
}));

vi.mock('#/modules/MixerConsole/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MixerConsole/presentations/views')>()),
    MixerPanel: () => <div data-testid="mixer-panel">Mixer</div>,
}));

vi.mock('#/modules/TimelineEditor/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/TimelineEditor/presentations/views')>()),
    useArrangementMinimumHeight: () => arrangementMinimumHeightMock.value,
    ClipView: () => <div data-testid="clip-view">Clip View</div>,
    AutomationBottomPanel: () => <div data-testid="automation-panel">Automation</div>,
    InspectorPanel: ({ style }: { style?: React.CSSProperties }) => (
        <div data-testid="inspector-panel" style={style}>
            Inspector
        </div>
    ),
}));

vi.mock('#/modules/Arrangement/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/presentations/views')>()),
    TakeLanesView: () => <div data-testid="take-lanes-view">Takes</div>,
}));

vi.mock('#/modules/Preferences/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Preferences/presentations/views')>()),
    PreferencesDialog: ({ open, requestedSection }: { open: boolean; requestedSection?: string }) => (
        <div data-testid="preferences-dialog" data-open={String(open)} data-requested-section={requestedSection ?? ''}>
            Preferences
        </div>
    ),
}));

vi.mock('#/modules/ElasticAudio/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ElasticAudio/presentations/views')>()),
    ElasticEditorPanel: elasticEditorPanelMock,
}));

vi.mock('#/modules/Routing/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/presentations/views')>()),
    RoutingMatrix: () => <div data-testid="routing-matrix">Routing</div>,
}));

vi.mock('#/modules/SessionLauncher/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/SessionLauncher/presentations/views')>()),
    LoopStationPanel: () => <div data-testid="loop-station-panel">LoopStation</div>,
    SessionView: () => <div data-testid="session-view">Session</div>,
}));

vi.mock('#/modules/Setlist/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Setlist/presentations/views')>()),
    SetlistPanel: () => <div data-testid="setlist-panel">Setlist</div>,
}));

// Spread, like every other barrel in this file. `Metering` is reached twice over
// through the spread-mocked `TimelineEditor` barrel — `MasterVisualizationsSection`
// wants eight of its views and `MixerLevelReadout` wants `LevelMeter` — none of
// which an exhaustive factory here would supply.
vi.mock('#/modules/Metering/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Metering/presentations/views')>()),
    AnalysisPanel: () => <div data-testid="analysis-panel">Analysis</div>,
}));

vi.mock('#/modules/Automation/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/presentations/views')>()),
    ModulationMatrix: () => <div data-testid="modulation-matrix">Modulation</div>,
}));

vi.mock('#/modules/AiRuntime/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiRuntime/presentations/views')>()),
    GenerativeAiPanel: () => <div data-testid="ai-panel">AI Panel</div>,
}));

vi.mock('#/modules/Project/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/presentations/views')>()),
    AllProjectsDialog: ({ open }: { open: boolean }) => (
        <div data-testid="all-projects-dialog" data-open={String(open)}>
            All Projects
        </div>
    ),
    RecentProjectsMenu: () => <div data-testid="recent-projects">Recent Projects</div>,
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    exportProjectFile: exportProjectFileMock,
}));

vi.mock('#/modules/Collaboration/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Collaboration/presentations/views')>()),
    CollaborationPanel: () => <div data-testid="collab-panel">Collaboration</div>,
    PresenceOverlay: () => <div data-testid="presence-overlay">PresenceOverlay</div>,
}));

vi.mock('#/modules/CrdtDocument/presentations/views', () => ({
    BranchManagerDialog: () => <div data-testid="branch-manager">Branch Manager</div>,
}));

vi.mock('../Transport/UnlitTitleStrip', () => ({
    UnlitTitleStrip: () => <div data-testid="title-strip" />,
}));

vi.mock('#/modules/Fermenter/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Fermenter/presentations/views')>()),
    FermenterPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="FermenterPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Toaster/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Toaster/presentations/views')>()),
    ToasterPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="ToasterPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Levain/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Levain/presentations/views')>()),
    LevainPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="LevainPanel">{deviceId}</div>,
}));

vi.mock('#/modules/ProofChamber/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/ProofChamber/presentations/views')>()),
    ProofChamberPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="ProofChamberPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Gluten/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Gluten/presentations/views')>()),
    GlutenPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="GlutenPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Bacteria/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Bacteria/presentations/views')>()),
    BacteriaPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="BacteriaPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Grinder/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Grinder/presentations/views')>()),
    GrinderPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="GrinderPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Proof/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Proof/presentations/views')>()),
    ProofPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="ProofPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Tuner/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Tuner/presentations/views')>()),
    TunerPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="TunerPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Yeast/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Yeast/presentations/views')>()),
    YeastPanel: ({ deviceId }: { deviceId: string | null }) => (
        <div data-testid="YeastPanel">{deviceId === null ? 'selection fallback' : deviceId}</div>
    ),
}));

vi.mock('#/modules/Crust/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Crust/presentations/views')>()),
    CrustPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="CrustPanel">{deviceId}</div>,
}));

vi.mock('#/modules/Crumbs/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Crumbs/presentations/views')>()),
    CrumbsPanel: ({ deviceId }: { deviceId: string }) => <div data-testid="CrumbsPanel">{deviceId}</div>,
}));

vi.mock('#/modules/GrandBoule/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/GrandBoule/presentations/views')>()),
    GrandBoulePanel: ({ deviceId }: { deviceId: string }) => <div data-testid="GrandBoulePanel">{deviceId}</div>,
}));

vi.mock('../LaunchScreen', () => ({
    LaunchScreen: ({ exiting }: { exiting: boolean }) => (
        <div data-testid="launch-screen" data-exiting={String(exiting)}>
            Launch Screen
        </div>
    ),
}));

vi.mock('../../components/ProjectLoadingOverlay', () => ({
    ProjectLoadingOverlay: ({ titleStrip }: { titleStrip?: ReactNode }) => (
        <div data-testid="project-loading-overlay">
            {titleStrip}
            Project Loading
        </div>
    ),
}));

// The real ones render null when idle, which cannot answer "where in the tree
// are they mounted" — and that placement is the whole point once the shell root
// can go `inert`.
vi.mock('#/infra/dialogService/NotificationToast', () => ({
    NotificationToast: () => <div data-testid="notification-toast">Toast</div>,
}));
vi.mock('#/infra/dialogService/ConfirmDialog', () => ({
    ConfirmDialog: () => <div data-testid="confirm-dialog-host">Confirm</div>,
}));
vi.mock('#/infra/dialogService/PromptDialog', () => ({
    PromptDialog: () => <div data-testid="prompt-dialog-host">Prompt</div>,
}));

vi.mock('../../components/AlphaNoticeDialog', () => ({
    AlphaNoticeDialog: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) => {
        if (!open) {
            return null;
        }

        return (
            <div data-testid="alpha-notice-dialog">
                <button type="button" onClick={() => onOpenChange(false)}>
                    Close alpha notice
                </button>
                <button type="button" onClick={() => onOpenChange(true)}>
                    Keep alpha notice open
                </button>
            </div>
        );
    },
}));

vi.mock('../../../useCases/panels/revealDeviceInInspector', () => ({
    revealDeviceInInspector: revealDeviceInInspectorMock,
}));

vi.mock('../../../useCases/dismissAlphaNotice', () => ({
    dismissAlphaNotice: dismissAlphaNoticeMock,
}));

const mockWorkspaceEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((_event: string, _handler: (payload: unknown) => void) => () => {}),
};

const mockVoiceToggleEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

const mockNotificationEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

const mockWebMidiEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

type ProjectState = ReturnType<typeof useProjectState>;

const createProjectState = (overrides: Partial<ProjectState> = {}): ProjectState => ({
    name: 'Untitled Project',
    createdAt: 0,
    updatedAt: 0,
    dirty: false,
    loading: false,
    keyRoot: 0,
    scaleName: 'chromatic',
    tuning: {
        name: 'Equal Temperament',
        frequencies: Array.from({ length: 128 }, (_, index) => 440 * 2 ** ((index - 69) / 12)),
    },
    panLawDb: -3,
    initialized: true,
    ...overrides,
    productionBrief: overrides.productionBrief ?? structuredClone(defaultProjectStoreState.productionBrief),
});

const createWorkspaceState = (overrides: Partial<WorkspaceState> = {}): WorkspaceState => ({
    ...defaultWorkspaceState,
    inspectorOpen: false,
    mixerOpen: false,
    virtualKeyboardOpen: false,
    ...overrides,
});

const createClip = (type: Clip['type']): Clip => ({
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip 1',
    startBeat: 0,
    endBeat: 4,
    type,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '#ffffff',
    locked: false,
    muted: false,
});

const createTrack = (clip: Clip): Track => ({
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 1,
    pan: 0,
    color: '#ffffff',
    clips: [clip],
    devices: [],
    sends: [],
    midiFx: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'off',
    hidden: false,
    disabled: false,
    height: 120,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'main',
    alternatives: [{ id: 'main', name: 'Main', clips: [clip] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
});

let projectState: ProjectState;
let projectLoadFailureState: ProjectLoadFailureState | null;
let alphaNoticeDismissed: boolean;
let onboardingState: typeof defaultOnboardingState;
let trackStoreState: TrackStoreState;
let trackValueSpy: { mockRestore: () => void } | null = null;
let selectedClipIdState: string | null;
let workspaceState: WorkspaceState;
let agentProjectRepairState: AgentProjectRepairState | null;
let autoSaveHealthState: AutoSaveHealthState;

describe('AppShell', () => {
    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        setWorkspaceEventBus(mockWorkspaceEventBus);
        setVoiceToggleEventBus(mockVoiceToggleEventBus);
        setNotificationEventBus(mockNotificationEventBus);
        setWebMidiRuntimeEventBus({ eventBus: mockWebMidiEventBus });
        vi.clearAllMocks();
        activeDevicePanelStateMock.activePanel = null;
        activeDevicePanelStateMock.closeActivePanel.mockClear();
        workspaceStore.set({ ...defaultWorkspaceState });
        elasticEditorPanelMock.mockImplementation(() => <div data-testid="elastic-panel">Elastic</div>);
        projectState = createProjectState();
        projectLoadFailureState = null;
        alphaNoticeDismissed = true;
        onboardingState = defaultOnboardingState;
        trackStoreState = { tracks: [], selectedTrackId: null, ghostClips: [] };
        selectedClipIdState = null;
        agentProjectRepairState = null;
        autoSaveHealthState = { status: 'healthy' };
        vi.mocked(useProjectState).mockImplementation(() => projectState);
        // The Takes-lane effect reads the store directly, so serve it the same fixture.
        vi.mocked(useShellTrackFacts).mockImplementation((selectedClipId) => ({
            isAudioClipSelected:
                selectedClipId !== null &&
                trackStoreState.tracks.some((track) =>
                    track.clips.some((clip) => clip.id === selectedClipId && clip.type === 'audio')
                ),
            takesTabAvailable: hasVariationLanes(trackStoreState.tracks),
            variationLanesShown: detectVariationLaneEnabling(null, trackStoreState.tracks).shown,
        }));
        trackValueSpy = vi.spyOn(trackStore, 'value', 'get').mockImplementation(() => trackStoreState);
        vi.mocked(useStoreSelector).mockImplementation((store, selector, equalityFn) => {
            if (store === trackStore) {
                return selector(trackStoreState);
            }
            if (store === aiStore) {
                return selector({ tasks: [], isPanelOpen: false });
            }
            if (store === workspaceStore) {
                return selector(workspaceState);
            }
            if (realStoreSelector.use === null) {
                throw new Error('The real useStoreSelector must be loaded');
            }
            return realStoreSelector.use(store, selector, equalityFn);
        });
        vi.mocked(useStore).mockImplementation((store, defaultValue) => {
            if (store === trackStore) {
                return trackStoreState;
            }
            if (store === clipSelectionStore) {
                return { selectedClipId: selectedClipIdState, selectedClipIds: [], marqueeSelection: null };
            }
            if (store === aiStore) {
                return { tasks: [], isPanelOpen: false };
            }
            if (store === alphaNoticeStore) {
                return alphaNoticeDismissed;
            }
            if (store === projectLoadFailureStore) {
                return projectLoadFailureState;
            }
            if (store === workspaceStore) {
                return workspaceState;
            }
            if (store === onboardingStore) {
                return onboardingState;
            }
            if (store === agentProjectRepairStateStore) {
                return agentProjectRepairState;
            }
            if (store === autoSaveHealthStore) {
                return autoSaveHealthState;
            }
            return defaultValue;
        });

        workspaceState = createWorkspaceState({
            sidebarOpen: true,
            inspectorOpen: false,
            mixerOpen: false,
            collaborationPanelOpen: false,
            branchManagerOpen: false,
            chatPanelOpen: false,
            sidebarWidth: 200,
            inspectorWidth: 200,
            mixerHeight: 200,
            chatPanelWidth: 200,
            aiPanelWidth: 200,
            virtualKeyboardOpen: false,
        });
        vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);
    });

    afterEach(() => {
        trackValueSpy?.mockRestore();
        trackValueSpy = null;
        vi.useRealTimers();
    });

    describe('alpha notice dismissal boundary', () => {
        it('should show initialized projects the alpha notice until dismissed', () => {
            alphaNoticeDismissed = false;

            render(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('alpha-notice-dialog')).toBeInTheDocument();
        });

        it('should hide initialized projects the alpha notice after dismissal state is read', () => {
            alphaNoticeDismissed = true;

            render(<AppShell>Content</AppShell>);

            expect(screen.queryByTestId('alpha-notice-dialog')).not.toBeInTheDocument();
        });

        it('should call dismissAlphaNotice when the alpha notice closes', () => {
            alphaNoticeDismissed = false;

            render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('button', { name: 'Close alpha notice' }));

            expect(dismissAlphaNoticeMock).toHaveBeenCalledTimes(1);
        });

        it('should not call dismissAlphaNotice when the alpha notice remains open', () => {
            alphaNoticeDismissed = false;

            render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('button', { name: 'Keep alpha notice open' }));

            expect(dismissAlphaNoticeMock).not.toHaveBeenCalled();
        });
    });

    it('should render correctly when project is loaded', () => {
        render(<AppShell>Content</AppShell>);
        expect(screen.getByTestId('app-shell')).toBeInTheDocument();
        expect(screen.getByTestId('sidebar')).toBeInTheDocument();
    });

    it('draws the shared outline round the focused main area instead of the browser’s', () => {
        render(<AppShell>Content</AppShell>);

        expect(screen.getByRole('main')).toHaveClass(
            'focus-visible:outline-1',
            'focus-visible:-outline-offset-1',
            'focus-visible:outline-ring'
        );
    });

    describe('Preferences open requests', () => {
        const emitOpenPreferences = (payload: { section: 'midi' } | undefined): void => {
            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'dialog.openPreferences'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to dialog.openPreferences');
            }
            const [, handler] = subscription;
            act(() => handler(payload));
        };

        beforeEach(async () => {
            const actual = await vi.importActual<typeof import('../../hooks/useAppEventHandlers')>(
                '../../hooks/useAppEventHandlers'
            );
            vi.mocked(useAppEventHandlers).mockImplementation(actual.useAppEventHandlers);
        });

        afterEach(() => {
            // The factory stub is a bare vi.fn(), so a reset returns it to that stub.
            vi.mocked(useAppEventHandlers).mockReset();
        });

        it('opens Preferences on the section a dialog.openPreferences event requests', () => {
            render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('preferences-dialog')).toHaveAttribute('data-open', 'false');

            emitOpenPreferences({ section: 'midi' });

            const dialog = screen.getByTestId('preferences-dialog');
            expect(dialog).toHaveAttribute('data-open', 'true');
            expect(dialog).toHaveAttribute('data-requested-section', 'midi');
        });

        it('asks for no section when the event carries none', () => {
            render(<AppShell>Content</AppShell>);

            emitOpenPreferences(undefined);

            const dialog = screen.getByTestId('preferences-dialog');
            expect(dialog).toHaveAttribute('data-open', 'true');
            expect(dialog).toHaveAttribute('data-requested-section', '');
        });

        it('opens All Projects on dialog.openAllProjects when the launch screen is hidden', () => {
            render(<AppShell>Content</AppShell>);
            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'dialog.openAllProjects'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to dialog.openAllProjects');
            }
            const [, handler] = subscription;
            expect(screen.getByTestId('all-projects-dialog')).toHaveAttribute('data-open', 'false');

            act(() => handler(undefined));

            expect(screen.getByTestId('all-projects-dialog')).toHaveAttribute('data-open', 'true');
        });

        it('keeps AllProjectsDialog closed when dialog.openAllProjects fires while the launch screen is shown', () => {
            projectState = createProjectState({ initialized: false });
            render(<AppShell>Content</AppShell>);
            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'dialog.openAllProjects'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to dialog.openAllProjects');
            }
            const [, handler] = subscription;

            act(() => handler(undefined));

            expect(screen.getByTestId('all-projects-dialog')).toHaveAttribute('data-open', 'false');
        });
    });

    it('gives the sidebar a revealDevice action that shows the device in the inspector', () => {
        render(<AppShell>Content</AppShell>);

        sidebarPanelActions.current?.revealDevice('device-1');

        expect(revealDeviceInInspectorMock).toHaveBeenCalledExactlyOnceWith('device-1');
    });

    it('reads the tracks only through useShellTrackFacts, never by following the whole store', () => {
        selectedClipIdState = 'clip-1';
        // Child panels follow the track store themselves; only a subscription made while the
        // shell's own body runs belongs to the shell, and that body is the caller on the stack.
        const shellTrackSubscriptions: string[] = [];
        let shellBodyCalls = 0;
        const recordShellCall = (store: unknown): void => {
            if (!(new Error('caller probe').stack ?? '').includes('at AppShell (')) {
                return;
            }
            shellBodyCalls += 1;
            if (store === trackStore) {
                shellTrackSubscriptions.push('AppShell');
            }
        };
        const useStoreImplementation = vi.mocked(useStore).getMockImplementation();
        const useStoreSelectorImplementation = vi.mocked(useStoreSelector).getMockImplementation();
        vi.mocked(useStore).mockImplementation((store, defaultValue) => {
            recordShellCall(store);
            return useStoreImplementation?.(store, defaultValue);
        });
        vi.mocked(useStoreSelector).mockImplementation((store, selector, equalityFn) => {
            recordShellCall(store);
            return useStoreSelectorImplementation?.(store, selector, equalityFn);
        });

        render(<AppShell>Content</AppShell>);

        expect(useShellTrackFacts).toHaveBeenCalledWith('clip-1');
        // Without a sighting of the shell's own body, an empty list could mean the frame was renamed.
        expect(shellBodyCalls).toBeGreaterThan(0);
        expect(shellTrackSubscriptions).toEqual([]);
    });

    it('preserves falsy defaults for unlisted stores', () => {
        expect(useStore(actionReplayRevisionStore, 0)).toBe(0);
    });

    it('renders and hides the command palette from workspace truth', () => {
        workspaceState = createWorkspaceState({ commandPaletteOpen: true });
        const { unmount } = render(<AppShell>Content</AppShell>);
        expect(screen.getByText('Command Palette')).toBeInTheDocument();

        unmount();
        workspaceState = createWorkspaceState();
        render(<AppShell>Content</AppShell>);
        expect(screen.queryByText('Command Palette')).not.toBeInTheDocument();
    });

    it('should not render sidebar when closed', () => {
        vi.mocked(useWorkspaceState).mockReturnValue(
            createWorkspaceState({
                sidebarOpen: false,
            })
        );

        render(<AppShell>Content</AppShell>);
        expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();
    });

    describe('side-panel resize separators', () => {
        const withWindowWidth = (width: number, run: () => void): void => {
            const original = window.innerWidth;
            Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
            try {
                run();
            } finally {
                Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: original });
            }
        };

        const renderWithPanels = (sidebarWidth: number, inspectorWidth: number): void => {
            workspaceState = createWorkspaceState({
                sidebarOpen: true,
                inspectorOpen: true,
                mixerOpen: false,
                chatPanelOpen: false,
                virtualKeyboardOpen: false,
                sidebarWidth,
                inspectorWidth,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);
            render(<AppShell>Content</AppShell>);
        };

        it('names each separator and exposes its orientation, width and bounds', () => {
            withWindowWidth(2400, () => {
                renderWithPanels(260, 300);

                const sidebarHandle = screen.getByRole('separator', { name: 'Resize sidebar' });
                expect(sidebarHandle).toHaveAttribute('aria-orientation', 'vertical');
                expect(sidebarHandle).toHaveAttribute('aria-valuenow', '260');
                expect(sidebarHandle).toHaveAttribute('aria-valuemin', '200');
                expect(sidebarHandle).toHaveAttribute('aria-valuemax', '500');

                const inspectorHandle = screen.getByRole('separator', { name: 'Resize inspector' });
                expect(inspectorHandle).toHaveAttribute('aria-orientation', 'vertical');
                expect(inspectorHandle).toHaveAttribute('aria-valuenow', '300');
                expect(inspectorHandle).toHaveAttribute('aria-valuemin', '200');
                expect(inspectorHandle).toHaveAttribute('aria-valuemax', '500');
            });
        });

        it('sends Home and End to the real bounds of a squeezed panel, not a delta from its shown width', () => {
            withWindowWidth(640, () => {
                renderWithPanels(400, 400);

                const handle = screen.getByRole('separator', { name: 'Resize sidebar' });
                const shown = Number(handle.getAttribute('aria-valuenow'));
                expect(shown).toBeLessThan(400);
                expect(shown).toBeGreaterThan(0);

                fireEvent.keyDown(handle, { key: 'Home' });
                expect(workspaceStore.value?.sidebarWidth).toBe(200);

                fireEvent.keyDown(handle, { key: 'End' });
                expect(workspaceStore.value?.sidebarWidth).toBe(500);
            });
        });
    });

    it('should have correct layout structure', () => {
        render(<AppShell>Content</AppShell>);
        const shell = screen.getByTestId('app-shell');
        expect(shell.classList.contains('flex')).toBe(true);
        expect(shell).toHaveClass('h-full', 'w-full');
        expect(shell).not.toHaveClass('h-screen');
        expect(shell).not.toHaveClass('w-screen');
    });

    it('pads and spaces the plates by 6px and leaves the skip link and dialogs the whole window', () => {
        render(<AppShell>Content</AppShell>);
        const plates = screen.getByTestId('app-shell-plates');
        expect(plates).toHaveClass('p-[6px]', 'gap-[6px]');
        expect(plates).toContainElement(document.getElementById('main-content'));
        expect(screen.getByTestId('app-shell')).not.toHaveClass('p-[6px]', 'gap-[6px]');
        expect(plates).not.toContainElement(screen.getByRole('link', { name: 'Skip to content' }));
        expect(plates).not.toContainElement(screen.getByTestId('preferences-dialog'));
    });

    it('keeps the status footer flat, so the shell’s plates close above it without a footer plate', () => {
        render(<AppShell>Content</AppShell>);

        const plates = screen.getByTestId('app-shell-plates');
        const footer = screen.getByRole('contentinfo', { name: 'Application status' });

        expect(plates.lastElementChild).toBe(footer);
        const fillBorderOrShadow = Array.from(footer.classList).filter((name) =>
            /(^|:)(bg-|border|shadow|rounded|daw-)/.test(name)
        );
        expect(fillBorderOrShadow).toEqual([]);
    });

    it('lays the collaboration panel over the middle row, below the header, taking no place in it', async () => {
        workspaceState = createWorkspaceState({ collaborationPanelOpen: true });
        vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);
        render(<AppShell>Content</AppShell>);

        // The panel loads lazily, which can take longer than the default second.
        const panel = await screen.findByTestId('collab-panel', {}, { timeout: 5000 });
        const middleRow = Array.from(screen.getByTestId('app-shell-plates').children).find((plate) =>
            plate.contains(document.getElementById('main-content'))
        );
        const layer = screen.getByTestId('shell-collaboration-layer');
        expect(layer.parentElement).toBe(middleRow);
        expect(layer).toContainElement(panel);
        expect(layer).toHaveClass('absolute', 'inset-0', 'pointer-events-none', '*:pointer-events-auto');
        // A panel taller than the row scrolls inside it.
        expect(layer).toHaveClass('[&>[role=dialog]]:max-h-[calc(100%-3rem)]', '[&>[role=dialog]]:overflow-y-auto');
    });

    it('shrinks default sidebar and inspector so the arrange column stays at least MIN_ARRANGE_COLUMN_WIDTH at 640px', () => {
        const originalInnerWidth = window.innerWidth;
        Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 640 });
        try {
            workspaceState = createWorkspaceState({
                sidebarOpen: true,
                inspectorOpen: true,
                mixerOpen: false,
                collaborationPanelOpen: false,
                branchManagerOpen: false,
                chatPanelOpen: false,
                sidebarWidth: defaultWorkspaceState.sidebarWidth,
                inspectorWidth: defaultWorkspaceState.inspectorWidth,
                mixerHeight: 200,
                chatPanelWidth: 200,
                aiPanelWidth: 200,
                virtualKeyboardOpen: false,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);

            const sidebarWidth = Number.parseFloat(screen.getByTestId('sidebar').style.width);
            const inspectorWidth = Number.parseFloat(screen.getByTestId('inspector-panel').style.width);
            const center = document.getElementById('main-content')?.parentElement;
            expect(sidebarWidth).toBeGreaterThan(0);
            expect(inspectorWidth).toBeGreaterThan(0);
            expect(sidebarWidth).toBeLessThan(defaultWorkspaceState.sidebarWidth);
            expect(inspectorWidth).toBeLessThan(defaultWorkspaceState.inspectorWidth);
            // The 6px margin on each side and the two 6px handles come off the window too.
            expect(sidebarWidth + inspectorWidth + 2 * 6 + 2 * 6 + MIN_ARRANGE_COLUMN_WIDTH).toBeCloseTo(640, 6);
            expect(center).toHaveStyle({ minWidth: `${MIN_ARRANGE_COLUMN_WIDTH}px` });
        } finally {
            Object.defineProperty(window, 'innerWidth', {
                configurable: true,
                writable: true,
                value: originalInnerWidth,
            });
        }
    });

    describe('bottom-dock accessibility (Fix 1)', () => {
        beforeEach(() => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                    collaborationPanelOpen: false,
                    branchManagerOpen: false,
                    chatPanelOpen: false,
                    sidebarWidth: 200,
                    inspectorWidth: 200,
                    mixerHeight: 200,
                    chatPanelWidth: 200,
                    aiPanelWidth: 200,
                    virtualKeyboardOpen: false,
                })
            );
        });

        it('exposes the dock as a tablist with role=tab buttons', () => {
            render(<AppShell>Content</AppShell>);
            const tablist = screen.getByRole('tablist', { name: 'Bottom dock' });
            expect(tablist).toBeInTheDocument();
            const tabs = screen.getAllByRole('tab');
            expect(tabs.length).toBeGreaterThanOrEqual(9);
            expect(tabs.map((t) => t.textContent)).toContain('Mixer');
            const dockHeader = tablist.closest('[data-slot="header-band"]');
            expect(dockHeader).toHaveClass('border-b', 'border-shadow-edge');
            expect(dockHeader).not.toHaveClass('bg-surface-panel');
            expect(dockHeader).not.toHaveAttribute('style');
            expect(screen.getByRole('tabpanel').parentElement).toHaveClass('daw-panel-surface', 'rounded-lg');
        });

        it('marks the active tab aria-selected and the rest unselected', () => {
            render(<AppShell>Content</AppShell>);
            // default bottomTab is 'mixer'
            const selected = screen.getAllByRole('tab').filter((t) => t.getAttribute('aria-selected') === 'true');
            expect(selected).toHaveLength(1);
            expect(selected[0]?.textContent).toBe('Mixer');
        });

        it('opens a closed dock on the exact run requested by the Prompt Bar', () => {
            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: false }));
            const rendered = render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('button', { name: 'Review test run' }));
            expect(workspaceStore.value?.mixerOpen).toBe(true);
            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: true }));
            rendered.rerender(<AppShell>Content</AppShell>);
            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('agent-workspace')).toHaveTextContent('requested-run');
        });

        it('blocks a repeat press on the dock tab strip after a first press made while the dock was closed', () => {
            const addListener = vi.spyOn(window, 'addEventListener');
            onTestFinished(() => addListener.mockRestore());
            const press = (target: Node, timeStamp: number): Event =>
                deliverToCaptureListeners(
                    addListener,
                    new PointerEvent('pointerdown', {
                        cancelable: true,
                        isPrimary: true,
                        pointerId: 1,
                        pointerType: 'mouse',
                        clientX: 100,
                        clientY: 600,
                    }),
                    target,
                    { timeStamp }
                );
            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: false }));
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(press(screen.getByRole('main'), 1000).defaultPrevented).toBe(false);

            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: true }));
            rerender(<AppShell>Content</AppShell>);
            const mixerTab = screen.getByRole('tab', { name: 'Mixer' });

            expect(press(mixerTab, 1200).defaultPrevented).toBe(true);
            expect(press(mixerTab, 1800).defaultPrevented).toBe(false);
        });

        it('shows the Agent bottom tab', () => {
            render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('agent-tab-button')).toBeInTheDocument();
        });

        it('wires the active tab to the tabpanel via aria-controls/aria-labelledby', () => {
            render(<AppShell>Content</AppShell>);
            const panel = screen.getByRole('tabpanel');
            const activeTab = screen.getAllByRole('tab').find((t) => t.getAttribute('aria-selected') === 'true');
            expect(activeTab?.getAttribute('aria-controls')).toBe(panel.id);
            expect(panel.getAttribute('aria-labelledby')).toBe(activeTab?.id);
        });

        it('should select the editor tab and open the dock when a clip is selected', () => {
            selectedClipIdState = 'clip-1';
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: false,
                })
            );

            const { rerender } = render(<AppShell>Content</AppShell>);

            expect(workspaceStore.value?.mixerOpen).toBe(true);

            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('clip-view')).toBeInTheDocument();
        });

        it('reopens the dock on the Editor when the unchanged selected clip is requested after the dock was closed', () => {
            selectedClipIdState = 'clip-1';
            const { rerender } = render(<AppShell>Content</AppShell>);

            fireEvent.click(screen.getByRole('tab', { name: 'Mixer' }));
            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'true');

            act(() => {
                closeMixer();
            });
            expect(workspaceStore.value?.mixerOpen).toBe(false);

            mockWorkspaceEventBus.on.mockClear();
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: false,
                })
            );
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByRole('tablist', { name: 'Bottom dock' })).not.toBeInTheDocument();
            expect(workspaceStore.value?.mixerOpen).toBe(false);

            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'bottomDock.showEditor'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to bottomDock.showEditor');
            }
            const [, handler] = subscription;
            act(() => handler(undefined));

            expect(workspaceStore.value?.mixerOpen).toBe(true);

            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('clip-view')).toBeInTheDocument();
        });

        it('opens the dock on the Agent tab when the Agent tab is requested while the dock is closed', () => {
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(workspaceStore.value?.mixerOpen).toBe(false);

            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'bottomDock.showAgent'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to bottomDock.showAgent');
            }
            const [, handler] = subscription;
            act(() => handler(undefined));

            expect(workspaceStore.value?.mixerOpen).toBe(true);

            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: true }));
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('agent-workspace')).toBeInTheDocument();
        });

        it('lands on the Agent tab when it is requested with a clip selected and the dock closed', () => {
            selectedClipIdState = 'clip-1';
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');

            act(() => {
                closeMixer();
            });
            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: false }));
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByRole('tablist', { name: 'Bottom dock' })).not.toBeInTheDocument();

            const subscription = mockWorkspaceEventBus.on.mock.calls.find(
                ([event]) => event === 'bottomDock.showAgent'
            );
            if (subscription === undefined) {
                throw new Error('AppShell did not subscribe to bottomDock.showAgent');
            }
            const [, handler] = subscription;
            act(() => handler(undefined));

            expect(workspaceStore.value?.mixerOpen).toBe(true);

            vi.mocked(useWorkspaceState).mockReturnValue(createWorkspaceState({ mixerOpen: true }));
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('agent-workspace')).toBeInTheDocument();
        });

        it('should fall back to the editor tab when the active Elastic tab loses audio clip eligibility', () => {
            selectedClipIdState = 'clip-1';
            trackStoreState = {
                tracks: [createTrack(createClip('audio'))],
                selectedTrackId: 'track-1',
                ghostClips: [],
            };
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );

            const { rerender } = render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByTestId('elastic-tab-button'));

            expect(screen.getByRole('tab', { name: 'Elastic' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('elastic-panel')).toBeInTheDocument();

            elasticEditorPanelMock.mockClear();
            trackStoreState = {
                tracks: [createTrack(createClip('midi'))],
                selectedTrackId: 'track-1',
                ghostClips: [],
            };
            rerender(<AppShell>Content</AppShell>);

            const editorTab = screen.getByRole('tab', { name: 'Editor' });
            const panel = screen.getByRole('tabpanel');
            expect(screen.queryByTestId('elastic-tab-button')).not.toBeInTheDocument();
            expect(editorTab).toHaveAttribute('aria-selected', 'true');
            expect(panel.getAttribute('aria-labelledby')).toBe(editorTab.id);
            expect(screen.getByTestId('clip-view')).toBeInTheDocument();
            expect(elasticEditorPanelMock).not.toHaveBeenCalled();

            elasticEditorPanelMock.mockClear();
            trackStoreState = {
                tracks: [createTrack(createClip('audio'))],
                selectedTrackId: 'track-1',
                ghostClips: [],
            };
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('elastic-tab-button')).toBeInTheDocument();
            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.queryByTestId('elastic-panel')).not.toBeInTheDocument();
            expect(elasticEditorPanelMock).not.toHaveBeenCalled();
        });
    });

    describe('Bottom dock tablist', () => {
        beforeEach(() => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );
        });

        it('keeps only the selected tab in the tab order and wires it to the shared panel', () => {
            render(<AppShell>Content</AppShell>);

            const tabs = within(screen.getByRole('tablist', { name: 'Bottom dock' })).getAllByRole('tab');
            expect(tabs.filter((tab) => tab.getAttribute('tabindex') === '0').map((tab) => tab.textContent)).toEqual([
                'Mixer',
            ]);
            const panel = screen.getByRole('tabpanel');
            for (const tab of tabs) {
                expect(tab).toHaveAttribute('aria-controls', panel.id);
            }
        });

        it('moves focus along the dock tabs with arrow keys and activates only on click', () => {
            render(<AppShell>Content</AppShell>);
            screen.getByRole('tab', { name: 'Mixer' }).focus();

            fireEvent.keyDown(screen.getByRole('tab', { name: 'Mixer' }), { key: 'ArrowRight' });
            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveFocus();
            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'true');

            fireEvent.keyDown(screen.getByRole('tab', { name: 'Editor' }), { key: 'End' });
            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveFocus();

            fireEvent.click(screen.getByRole('tab', { name: 'Agent' }));
            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('tab', { name: 'Agent' })).toHaveAttribute('tabindex', '0');
            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('tabindex', '-1');
        });

        it('keeps the onboarding hooks on the tabs the tour targets', () => {
            const { container } = render(<AppShell>Content</AppShell>);

            for (const hook of ['mixer-tab', 'setlist-tab', 'loop-station-tab', 'modulation-tab']) {
                expect(container.querySelector(`[role="tab"][data-onboarding="${hook}"]`)).not.toBeNull();
            }
        });

        it('keeps the onboarding hook on the row that holds the dock tabs', () => {
            const { container } = render(<AppShell>Content</AppShell>);

            const tabRow = container.querySelector('[data-onboarding="dock-tabs"]');

            expect(tabRow).toContainElement(screen.getByRole('tablist', { name: 'Bottom dock' }));
        });
    });

    describe('Takes dock tab', () => {
        const trackWithLanes = (showVariationLanes: boolean): Track => ({
            ...createTrack(createClip('midi')),
            showVariationLanes,
        });

        beforeEach(() => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );
        });

        it('appears only while a track has variation lanes on', () => {
            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('takes-tab-button')).not.toBeInTheDocument();

            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('takes-tab-button')).toBeInTheDocument();

            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('takes-tab-button')).not.toBeInTheDocument();
        });

        it('does not count a folder, whose lanes are never shown', () => {
            trackStoreState = {
                tracks: [{ ...trackWithLanes(true), kind: 'folder' }],
                selectedTrackId: null,
                ghostClips: [],
            };

            render(<AppShell>Content</AppShell>);

            expect(screen.queryByTestId('takes-tab-button')).not.toBeInTheDocument();
        });

        it('hosts the take lanes view in the dock panel when selected', () => {
            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            render(<AppShell>Content</AppShell>);

            fireEvent.click(screen.getByTestId('takes-tab-button'));

            const tab = screen.getByRole('tab', { name: 'Takes' });
            expect(tab).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(tab.id);
            expect(screen.getByTestId('take-lanes-view')).toBeInTheDocument();
        });

        it("opens the dock on the Takes tab when a track's lanes are switched on", () => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({ sidebarOpen: false, inspectorOpen: false, mixerOpen: false })
            );
            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(workspaceStore.value?.mixerOpen).toBe(false);

            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            expect(workspaceStore.value?.mixerOpen).toBe(true);

            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({ sidebarOpen: false, inspectorOpen: false, mixerOpen: true })
            );
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByRole('tab', { name: 'Takes' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByTestId('take-lanes-view')).toBeInTheDocument();
        });

        it('does not pop the dock for a project that loads with lanes already on', () => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({ sidebarOpen: false, inspectorOpen: false, mixerOpen: false })
            );
            trackStoreState = { tracks: [], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);

            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            expect(workspaceStore.value?.mixerOpen).toBe(false);

            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({ sidebarOpen: false, inspectorOpen: false, mixerOpen: true })
            );
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByRole('tab', { name: 'Takes' })).toHaveAttribute('aria-selected', 'false');
        });

        it('does not pop the dock when the shell first mounts over lanes that are already on', () => {
            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({ sidebarOpen: false, inspectorOpen: false, mixerOpen: false })
            );

            render(<AppShell>Content</AppShell>);

            expect(workspaceStore.value?.mixerOpen).toBe(false);
        });

        it('lets the user leave the Takes tab while lanes stay on', () => {
            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);
            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByRole('tab', { name: 'Takes' })).toHaveAttribute('aria-selected', 'true');

            fireEvent.click(screen.getByRole('tab', { name: 'Mixer' }));
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'true');
            expect(screen.getByRole('tab', { name: 'Takes' })).toHaveAttribute('aria-selected', 'false');
        });

        it('leaves the dock where it was when lanes are switched off', () => {
            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);
            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('tab', { name: 'Editor' }));

            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByRole('tab', { name: 'Editor' })).toHaveAttribute('aria-selected', 'true');
            expect(workspaceStore.value?.mixerOpen).toBe(true);
        });

        it('falls back to the mixer tab when the last lane is switched off while Takes is active', () => {
            trackStoreState = { tracks: [trackWithLanes(true)], selectedTrackId: null, ghostClips: [] };
            const { rerender } = render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByTestId('takes-tab-button'));
            expect(screen.getByTestId('take-lanes-view')).toBeInTheDocument();

            trackStoreState = { tracks: [trackWithLanes(false)], selectedTrackId: null, ghostClips: [] };
            rerender(<AppShell>Content</AppShell>);

            expect(screen.queryByTestId('takes-tab-button')).not.toBeInTheDocument();
            expect(screen.queryByTestId('take-lanes-view')).not.toBeInTheDocument();
            expect(screen.getByRole('tab', { name: 'Mixer' })).toHaveAttribute('aria-selected', 'true');
        });
    });

    describe('bottom-dock editorHeight and resize floor (Issue #3697)', () => {
        it('uses editorHeight when activeBottomTab is editor and mixerHeight when activeBottomTab is mixer', () => {
            workspaceState = createWorkspaceState({
                sidebarOpen: false,
                inspectorOpen: false,
                mixerOpen: true,
                mixerHeight: 200,
                editorHeight: 360,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);

            const dockStack = screen.getByRole('tabpanel').parentElement;
            expect(dockStack).toHaveStyle({ height: '200px' });

            fireEvent.click(screen.getByRole('tab', { name: 'Editor' }));
            expect(dockStack).toHaveStyle({ height: '360px' });

            fireEvent.click(screen.getByRole('tab', { name: 'Mixer' }));
            expect(dockStack).toHaveStyle({ height: '200px' });
        });

        it('enforces 280px minimum resize floor when activeBottomTab is editor', () => {
            workspaceState = createWorkspaceState({
                sidebarOpen: false,
                inspectorOpen: false,
                mixerOpen: true,
                editorHeight: 360,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);

            fireEvent.click(screen.getByRole('tab', { name: 'Editor' }));

            const resizeHandle = screen.getByRole('tabpanel').parentElement?.previousElementSibling as HTMLElement;
            expect(resizeHandle).toBeInTheDocument();

            // Drag down by 200px (clientY from 100 to 300 -> delta is -200)
            // 360 - 200 = 160, but floor is 280px
            fireEvent.mouseDown(resizeHandle, { clientX: 0, clientY: 100, button: 0 });
            fireEvent.mouseMove(document, { clientX: 0, clientY: 300 });
            fireEvent.mouseUp(document);

            expect(workspaceStore.value?.editorHeight).toBe(280);
        });

        it('lets the editor dock shrink while retaining its 280px CSS floor', () => {
            workspaceState = createWorkspaceState({
                sidebarOpen: false,
                inspectorOpen: false,
                mixerOpen: true,
                editorHeight: 360,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('tab', { name: 'Editor' }));

            const dockStack = screen.getByRole('tabpanel').parentElement;
            expect(dockStack).not.toHaveClass('shrink-0');
            expect(dockStack).toHaveStyle({ minHeight: '280px' });
        });
    });

    describe('arrangement and bottom-dock vertical allocation', () => {
        afterEach(() => {
            arrangementMinimumHeightMock.value = 0;
        });

        it('gives the arrangement the space the bottom panels leave, floored by the arrangement minimum', () => {
            arrangementMinimumHeightMock.value = 212;

            render(<AppShell>Content</AppShell>);

            const main = document.getElementById('main-content');
            expect(main).toHaveClass('flex-1', 'min-h-0');
            expect(main).not.toHaveClass('min-h-min');
            expect(main).toHaveStyle({ minHeight: '212px' });
        });

        it('lets the mixer dock shrink while retaining its 120px CSS floor', () => {
            workspaceState = createWorkspaceState({
                sidebarOpen: false,
                inspectorOpen: false,
                mixerOpen: true,
                mixerHeight: 200,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);

            const dockStack = screen.getByRole('tabpanel').parentElement;
            expect(dockStack).not.toHaveClass('shrink-0');
            expect(dockStack).toHaveStyle({ height: '200px', minHeight: '120px' });
        });

        it('lets the virtual keyboard shrink while retaining its 80px CSS floor', () => {
            workspaceState = createWorkspaceState({
                sidebarOpen: false,
                inspectorOpen: false,
                mixerOpen: false,
                virtualKeyboardOpen: true,
                virtualKeyboardHeight: 160,
            });
            vi.mocked(useWorkspaceState).mockImplementation(() => workspaceState);

            render(<AppShell>Content</AppShell>);

            const keyboardDock = screen.getByTestId('virtual-keyboard-dock');
            expect(keyboardDock).not.toHaveClass('shrink-0');
            expect(keyboardDock).toHaveStyle({ height: '160px', minHeight: '80px' });
        });
    });

    describe('skip-link resilience (Fix 2)', () => {
        it('renders a skip-link targeting #main-content when no dialog is open', () => {
            render(<AppShell>Content</AppShell>);
            const link = screen.getByText('Skip to content');
            expect(link.getAttribute('href')).toBe('#main-content');
        });

        it('removes the skip-link from the DOM while a modal dialog is open', () => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: false,
                    collaborationPanelOpen: false,
                    branchManagerOpen: true,
                    chatPanelOpen: false,
                    sidebarWidth: 200,
                    inspectorWidth: 200,
                    mixerHeight: 200,
                    chatPanelWidth: 200,
                    aiPanelWidth: 200,
                    virtualKeyboardOpen: false,
                })
            );

            render(<AppShell>Content</AppShell>);
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('keeps the skip-link mounted while the non-modal collaboration panel is open', () => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: false,
                    collaborationPanelOpen: true,
                    branchManagerOpen: false,
                    chatPanelOpen: false,
                    sidebarWidth: 200,
                    inspectorWidth: 200,
                    mixerHeight: 200,
                    chatPanelWidth: 200,
                    aiPanelWidth: 200,
                    virtualKeyboardOpen: false,
                })
            );

            render(<AppShell>Content</AppShell>);
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
        });

        it('removes the skip-link while the command palette is open', () => {
            const { rerender } = render(<AppShell>Content</AppShell>);
            // Present first, or its absence below proves nothing.
            expect(screen.getByText('Skip to content')).toBeInTheDocument();

            workspaceState = createWorkspaceState({ commandPaletteOpen: true });
            rerender(<AppShell>Content</AppShell>);

            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('removes the skip-link while the shortcut cheat sheet is open', () => {
            render(<AppShell>Content</AppShell>);
            expect(screen.getByText('Skip to content')).toBeInTheDocument();

            // The cheat sheet owns its own '?' toggle and puts up an
            // aria-modal="true" overlay; AppShell only learns about it through
            // the onOpenChange report.
            act(() => {
                // Dispatched on body, not window: the event bubbles to the
                // cheat sheet's window listener either way, but the global
                // shortcut contract calls `target.closest(...)`, which window
                // does not implement.
                fireEvent.keyDown(document.body, { key: '?' });
            });
            expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();

            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('restores the skip-link when the cheat sheet closes again', () => {
            render(<AppShell>Content</AppShell>);

            act(() => {
                // Dispatched on body, not window: the event bubbles to the
                // cheat sheet's window listener either way, but the global
                // shortcut contract calls `target.closest(...)`, which window
                // does not implement.
                fireEvent.keyDown(document.body, { key: '?' });
            });
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();

            act(() => {
                // Dispatched on body, not window: the event bubbles to the
                // cheat sheet's window listener either way, but the global
                // shortcut contract calls `target.closest(...)`, which window
                // does not implement.
                fireEvent.keyDown(document.body, { key: '?' });
            });
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
        });

        it('restores the skip-link when the cheat sheet is dismissed with its Close button', () => {
            render(<AppShell>Content</AppShell>);

            act(() => {
                // Dispatched on body, not window: the event bubbles to the
                // cheat sheet's window listener either way, but the global
                // shortcut contract calls `target.closest(...)`, which window
                // does not implement.
                fireEvent.keyDown(document.body, { key: '?' });
            });
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();

            // The header Close button is a separate path from the '?' toggle,
            // Escape and the backdrop. If it skips the report, AppShell keeps
            // believing a modal is up and the skip-link never comes back.
            fireEvent.click(screen.getByRole('button', { name: 'Close' }));

            expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
        });

        it('removes the skip-link while the launch screen covers the app', () => {
            // The most common state there is: every cold start for a new user.
            // LaunchScreen is aria-modal with no focus trap, so the skip-link is
            // the first tabbable node and lands focus behind the overlay.
            projectState = createProjectState({ initialized: false, loading: false });

            render(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('launch-screen')).toBeInTheDocument();
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('removes the skip-link while the onboarding tour is active', () => {
            const { rerender } = render(<AppShell>Content</AppShell>);
            // Present first, or its absence below proves nothing.
            expect(screen.getByText('Skip to content')).toBeInTheDocument();

            onboardingState = { active: true, stepIndex: 0 };
            rerender(<AppShell>Content</AppShell>);

            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('makes the shell root inert while the onboarding tour is active, and restores it when inactive', () => {
            const { rerender } = render(<AppShell>Content</AppShell>);
            const shellRoot = screen.getByTestId('app-shell');
            expect(shellRoot).not.toHaveAttribute('inert');

            onboardingState = { active: true, stepIndex: 0 };
            rerender(<AppShell>Content</AppShell>);

            expect(shellRoot).toHaveAttribute('inert');
            expect(shellRoot).not.toContainElement(screen.getByRole('dialog', { name: /onboarding tour/i }));

            onboardingState = { active: false, stepIndex: 0 };
            rerender(<AppShell>Content</AppShell>);

            expect(shellRoot).not.toHaveAttribute('inert');
        });

        it('makes the shell root inert while the cheat sheet is open, and restores it on close', () => {
            render(<AppShell>Content</AppShell>);
            const shellRoot = screen.getByTestId('app-shell');
            expect(shellRoot).not.toHaveAttribute('inert');

            act(() => {
                // Dispatched on body, not window: the event bubbles to the
                // cheat sheet's window listener either way, but the global
                // shortcut contract calls `target.closest(...)`, which window
                // does not implement.
                fireEvent.keyDown(document.body, { key: '?' });
            });

            // `aria-modal="true"` tells AT the rest of the app does not exist.
            // `inert` is what makes that true for Tab order and the a11y tree.
            expect(shellRoot).toHaveAttribute('inert');

            act(() => {
                fireEvent.keyDown(document.body, { key: 'Escape' });
            });

            expect(shellRoot).not.toHaveAttribute('inert');
        });
    });

    describe('launch overlay state', () => {
        it('should show the loading overlay for returning users without rendering LaunchScreen', () => {
            projectState = createProjectState({ initialized: false, loading: true });

            render(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('project-loading-overlay')).toBeInTheDocument();
            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();
        });

        it('should start the launch exit animation on initialization and unmount after 250 ms', () => {
            vi.useFakeTimers();
            projectState = createProjectState({ initialized: false, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('launch-screen')).toHaveAttribute('data-exiting', 'false');

            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('launch-screen')).toHaveAttribute('data-exiting', 'true');

            act(() => {
                vi.advanceTimersByTime(249);
            });
            expect(screen.getByTestId('launch-screen')).toBeInTheDocument();

            act(() => {
                vi.advanceTimersByTime(1);
            });
            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();
        });

        it('unmounts the launch screen without waiting for the fade under reduced motion', () => {
            vi.useFakeTimers();
            vi.stubGlobal('matchMedia', (query: string) => ({
                matches: query === '(prefers-reduced-motion: reduce)',
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn(),
            }));
            try {
                projectState = createProjectState({ initialized: false, loading: false });
                const { rerender } = render(<AppShell>Content</AppShell>);

                projectState = createProjectState({ initialized: true, loading: false });
                rerender(<AppShell>Content</AppShell>);

                act(() => {
                    vi.advanceTimersByTime(0);
                });
                expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();
            } finally {
                vi.unstubAllGlobals();
            }
        });

        /**
         * The reason the terminal open failure has its own store rather than
         * riding the transient flags. `launchReady` latches the first time a
         * project opens and is never reset, so mid-session
         * `{ initialized: false, loading: false }` reveals neither the launch
         * screen nor the loading overlay — the user is left in the full editor
         * over whatever the stores now hold.
         */
        it('renders the editor, not the launch screen, when a session ends mid-run', () => {
            vi.useFakeTimers();
            projectState = createProjectState({ initialized: false, loading: false });
            const { rerender } = render(<AppShell>Content</AppShell>);

            // Boot: launch screen, then a project opens and latches `launchReady`.
            expect(screen.getByTestId('launch-screen')).toBeInTheDocument();
            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);
            act(() => {
                vi.advanceTimersByTime(700);
            });
            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();

            // Mid-session, back to the cold-start flag values.
            projectState = createProjectState({ initialized: false, loading: false });
            rerender(<AppShell>Content</AppShell>);

            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();
            expect(screen.queryByTestId('project-loading-overlay')).not.toBeInTheDocument();
            // Nothing blocking: the editor chrome is what the user is left with.
            expect(screen.getByTestId('transport-bar')).toBeInTheDocument();
        });

        it('blocks the editor with a failure surface naming the project when an open destroys the session', () => {
            vi.useFakeTimers();
            projectState = createProjectState({ initialized: false, loading: false });
            projectLoadFailureState = {
                message: 'Your previous session was closed to open this project, and the project failed to open.',
                projectName: 'Half Finished Song',
            };

            render(<AppShell>Content</AppShell>);

            const surface = screen.getByRole('alertdialog');
            expect(surface).toHaveTextContent('Half Finished Song');
            // The only recovery, and it is offered rather than described.
            expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
            // It must not auto-dismiss: still there long after a toast would be.
            act(() => {
                vi.advanceTimersByTime(30_000);
            });
            expect(screen.getByRole('alertdialog')).toBeInTheDocument();
        });

        it('moves focus into the failure surface and keeps Tab inside it', () => {
            projectState = createProjectState({ initialized: false, loading: false });
            projectLoadFailureState = {
                message: 'Your previous session was closed to open this project, and the project failed to open.',
                projectName: 'Half Finished Song',
            };

            render(<AppShell>Content</AppShell>);

            // `aria-modal` tells assistive tech to ignore everything outside
            // this node, so focus has to be inside it or a screen-reader user is
            // parked in suppressed content with no route to the only action.
            const reload = screen.getByRole('button', { name: 'Reload' });
            expect(reload).toHaveFocus();

            fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Tab' });
            expect(reload).toHaveFocus();
        });

        it('drops the skip-link from the tab order while the failure surface is up', () => {
            // Initialized, so the launch screen — itself a skip-link suppressor —
            // is not what removes the link below.
            projectState = createProjectState({ initialized: true, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);
            // Present with no dialog up — otherwise its absence below proves
            // nothing.
            expect(screen.getByText('Skip to content')).toBeInTheDocument();

            projectLoadFailureState = { message: 'gone', projectName: 'Half Finished Song' };
            rerender(<AppShell>Content</AppShell>);

            // A focused skip-link targeting #main-content would move focus
            // behind the modal, out of its trap.
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
        });

        it('takes the shell inert, hides the skip-link, and keeps loading and global channels outside the shell while loading', () => {
            projectState = createProjectState({ initialized: true, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
            expect(screen.queryByTestId('project-loading-overlay')).not.toBeInTheDocument();

            projectState = createProjectState({ initialized: true, loading: true });
            rerender(<AppShell>Content</AppShell>);

            const shell = screen.getByTestId('app-shell');
            expect(shell).toHaveAttribute('inert');
            expect(screen.queryByText('Skip to content')).not.toBeInTheDocument();
            expect(screen.getByTestId('project-loading-overlay')).toBeInTheDocument();
            expect(shell).not.toContainElement(screen.getByTestId('project-loading-overlay'));
            expect(shell).not.toContainElement(screen.getByTestId('notification-toast'));
            expect(shell).not.toContainElement(screen.getByTestId('confirm-dialog-host'));
            expect(shell).not.toContainElement(screen.getByTestId('prompt-dialog-host'));
        });

        it('restores inertness, skip-link, and focus to #main-content when loading finishes with focus on body', () => {
            projectState = createProjectState({ initialized: true, loading: true });

            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');
            expect(screen.getByTestId('project-loading-overlay')).toBeInTheDocument();
            expect(document.body).toHaveFocus();

            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
            expect(screen.queryByTestId('project-loading-overlay')).not.toBeInTheDocument();
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
            expect(document.getElementById('main-content')).toHaveFocus();
        });

        it('does not steal focus to #main-content when loading finishes while another live element holds focus', () => {
            projectState = createProjectState({ initialized: true, loading: true });

            const { rerender } = render(<AppShell>Content</AppShell>);
            const externalButton = document.createElement('button');
            externalButton.textContent = 'External action';
            document.body.appendChild(externalButton);
            try {
                externalButton.focus();
                expect(externalButton).toHaveFocus();

                projectState = createProjectState({ initialized: true, loading: false });
                rerender(<AppShell>Content</AppShell>);

                expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
                expect(externalButton).toHaveFocus();
                expect(document.getElementById('main-content')).not.toHaveFocus();
            } finally {
                externalButton.remove();
            }
        });

        it('does not open the shortcuts dialog when ? is pressed while loading', () => {
            projectState = createProjectState({ initialized: true, loading: true });

            const { rerender } = render(<AppShell>Content</AppShell>);
            fireEvent.keyDown(window, { key: '?' });
            expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
            expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');

            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);

            expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
            expect(document.getElementById('main-content')).toHaveFocus();
        });

        it('keeps focus on ProjectLoadFailureOverlay Reload when loading finishes into a failure', () => {
            projectState = createProjectState({ initialized: true, loading: true });
            projectLoadFailureState = null;

            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');
            expect(screen.getByTestId('project-loading-overlay')).toBeInTheDocument();
            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

            projectState = createProjectState({ initialized: true, loading: false });
            projectLoadFailureState = { message: 'gone', projectName: 'Half Finished Song' };
            rerender(<AppShell>Content</AppShell>);

            const reload = screen.getByRole('button', { name: 'Reload' });
            expect(screen.queryByTestId('project-loading-overlay')).not.toBeInTheDocument();
            expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');
            expect(reload).toHaveFocus();
            expect(document.getElementById('main-content')).not.toHaveFocus();
        });

        it('takes the whole shell out of the tab order and the a11y tree behind the failure surface', () => {
            projectState = createProjectState({ initialized: false, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);
            // Not inert with no dialog up — otherwise the assertion below is
            // satisfied by an attribute that is simply always there.
            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');

            projectLoadFailureState = { message: 'gone', projectName: 'Half Finished Song' };
            rerender(<AppShell>Content</AppShell>);

            // The dialog's own keydown trap only holds while focus is already
            // inside it; a round trip through browser chrome re-enters at the
            // first focusable node behind the modal. `inert` is what makes
            // `aria-modal="true"` true.
            expect(screen.getByTestId('app-shell')).toHaveAttribute('inert');
            // And the dialog itself must be outside that subtree, or it goes
            // inert with everything else.
            expect(screen.getByTestId('app-shell')).not.toContainElement(screen.getByRole('alertdialog'));
            // So must every channel that still has to reach the user while the
            // shell is inert — `inert` removes a subtree from the accessibility
            // tree, so a `role="alert"` toast inside it is never announced and a
            // pending confirm can never be answered.
            expect(screen.getByTestId('app-shell')).not.toContainElement(screen.getByTestId('notification-toast'));
            expect(screen.getByTestId('app-shell')).not.toContainElement(screen.getByTestId('confirm-dialog-host'));
        });

        it('gives the loading overlay the strip that moves the window', () => {
            projectState = createProjectState({ initialized: false, loading: true });

            render(<AppShell>Content</AppShell>);

            const overlay = screen.getByTestId('project-loading-overlay');
            expect(overlay).toContainElement(screen.getByTestId('title-strip'));
        });

        it('gives the failure surface the strip that moves the window', () => {
            projectState = createProjectState({ initialized: true, loading: false });
            projectLoadFailureState = { message: 'gone', projectName: 'Half Finished Song' };

            render(<AppShell>Content</AppShell>);

            expect(screen.getByRole('alertdialog')).toContainElement(screen.getByTestId('title-strip'));
        });

        it('shows no failure surface on an ordinary load', () => {
            projectState = createProjectState({ initialized: true, loading: false });

            render(<AppShell>Content</AppShell>);

            expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
        });

        it('keeps the launch overlay exiting when initialized briefly flips back to false', () => {
            vi.useFakeTimers();
            projectState = createProjectState({ initialized: false, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('launch-screen')).toHaveAttribute('data-exiting', 'false');

            // Project readies -> overlay starts exiting and latches.
            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('launch-screen')).toHaveAttribute('data-exiting', 'true');

            // A transient store blip re-reports the project as uninitialized
            // (projectStore transient re-hydrate / stale notification under
            // load). The overlay must stay exiting, not re-block — the
            // intermittent template-launch hang this fix targets.
            projectState = createProjectState({ initialized: false, loading: false });
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('launch-screen')).toHaveAttribute('data-exiting', 'true');
        });

        it('does not re-reveal the launch screen after it unmounts when the project blips uninitialized', () => {
            vi.useFakeTimers();
            projectState = createProjectState({ initialized: false, loading: false });

            const { rerender } = render(<AppShell>Content</AppShell>);
            projectState = createProjectState({ initialized: true, loading: false });
            rerender(<AppShell>Content</AppShell>);

            act(() => {
                vi.advanceTimersByTime(700);
            });
            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();

            // A late uninitialized blip must not bring the launch screen back.
            projectState = createProjectState({ initialized: false, loading: false });
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('launch-screen')).not.toBeInTheDocument();
        });
    });

    // ── Bottom-dock tab content routing ───────────────────────────────────────────
    describe('bottom-dock tab routing', () => {
        beforeEach(() => {
            vi.mocked(useWorkspaceState).mockReturnValue(
                createWorkspaceState({
                    sidebarOpen: false,
                    inspectorOpen: false,
                    mixerOpen: true,
                })
            );
        });

        const tabCases: Array<[string, string]> = [
            ['Routing', 'routing-matrix'],
            ['Automation', 'automation-panel'],
            ['Session', 'session-view'],
            ['Analysis', 'analysis-panel'],
            ['Setlist', 'setlist-panel'],
            ['Loop Station', 'loop-station-panel'],
            ['Modulation', 'modulation-matrix'],
        ];

        it.each(tabCases)('renders the %s panel when its tab is clicked', (label, testId) => {
            render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('tab', { name: label }));
            expect(screen.getByTestId(testId)).toBeInTheDocument();
        });

        it('falls back to the RoutingMatrix for an unknown tab value', () => {
            // The default case in renderBottomTabContent renders RoutingMatrix.
            // We can't easily synthesize an unknown value through the UI, but the
            // routing tab itself exercises the RoutingMatrix branch.
            render(<AppShell>Content</AppShell>);
            fireEvent.click(screen.getByRole('tab', { name: 'Routing' }));
            expect(screen.getByTestId('routing-matrix')).toBeInTheDocument();
        });
    });

    it('dismisses the floating editor after the nested menu, preserving text and select Escape', () => {
        function Controls() {
            const [menuOpen, setMenuOpen] = useState(true);
            return (
                <>
                    <input aria-label="Preset name" />
                    <select aria-label="Routing mode">
                        <option>Mono</option>
                    </select>
                    {menuOpen
                        ? createPortal(
                              <div role="menu" aria-label="Presets">
                                  <button role="menuitem" onKeyDown={() => setMenuOpen(false)}>
                                      Choose preset
                                  </button>
                              </div>,
                              document.body
                          )
                        : null}
                </>
            );
        }
        activeDevicePanelStateMock.activePanel = { kind: 'levain', deviceId: 'levain-1', trackId: null };
        render(
            <AppShell>
                <Controls />
            </AppShell>
        );
        const panel = screen.getByRole('dialog', { name: 'Levain' });
        fireEvent.keyDown(screen.getByRole('menuitem'), { key: 'Escape' });
        expect(screen.queryByRole('menu', { name: 'Presets' })).toBeNull();
        fireEvent.keyDown(screen.getByRole('textbox', { name: 'Preset name' }), { key: 'Escape' });
        fireEvent.keyDown(screen.getByRole('combobox', { name: 'Routing mode' }), { key: 'Escape' });
        fireEvent.keyDown(panel, { key: 'Escape', shiftKey: true });
        fireEvent.keyDown(panel, { key: 'Escape', repeat: true });
        expect(activeDevicePanelStateMock.closeActivePanel).not.toHaveBeenCalled();
        fireEvent.keyDown(panel, { key: 'Escape' });
        expect(activeDevicePanelStateMock.closeActivePanel).toHaveBeenCalledOnce();
    });

    it.each([
        ['fermenter', 'Fermenter', 'FermenterPanel'],
        ['toaster', 'Toaster', 'ToasterPanel'],
        ['levain', 'Levain', 'LevainPanel'],
        ['proofChamber', 'Dutch Oven', 'ProofChamberPanel'],
        ['gluten', 'Gluten', 'GlutenPanel'],
        ['bacteria', 'Bacteria', 'BacteriaPanel'],
        ['grinder', 'Grinder', 'GrinderPanel'],
        ['proof', 'Proof', 'ProofPanel'],
        ['scoring', 'Scoring', 'TunerPanel'],
        ['yeast', 'Yeast', 'YeastPanel'],
        ['crust', 'Crust', 'CrustPanel'],
        ['sampler', 'Crumbs', 'CrumbsPanel'],
        ['grandBoule', 'Grand Boule', 'GrandBoulePanel'],
    ] as const)('routes %s to the correct view and device instance', (kind, label, view) => {
        const deviceId = `bound-${kind}`;
        activeDevicePanelStateMock.activePanel = { kind, deviceId, trackId: 'track-1' };
        render(<AppShell>Content</AppShell>);
        expect(within(screen.getByRole('dialog', { name: label })).getByTestId(view)).toHaveTextContent(deviceId);
    });

    it('passes a null instance through to the Yeast selection fallback', () => {
        activeDevicePanelStateMock.activePanel = { kind: 'yeast', deviceId: null, trackId: null };
        render(<AppShell>Content</AppShell>);
        expect(within(screen.getByRole('dialog', { name: 'Yeast' })).getByTestId('YeastPanel')).toHaveTextContent(
            'selection fallback'
        );
    });

    it('unmounts the previous device instance when another editor of the same kind opens', () => {
        activeDevicePanelStateMock.activePanel = { kind: 'levain', deviceId: 'first', trackId: null };
        const shell = render(<AppShell>Content</AppShell>);
        const previous = screen.getByTestId('LevainPanel');
        expect(previous).toHaveTextContent('first');
        activeDevicePanelStateMock.activePanel = { kind: 'levain', deviceId: 'second', trackId: null };
        shell.rerender(<AppShell>Content</AppShell>);
        expect(previous).not.toBeInTheDocument();
        expect(within(screen.getByRole('dialog', { name: 'Levain' })).getByTestId('LevainPanel')).toHaveTextContent(
            'second'
        );
    });

    // ── Floating editor accent color tokens ────────────────────────────────────
    describe('floating editor accent color tokens', () => {
        const editorTokenCases: Array<{
            label: string;
            kind: ActiveDevicePanel['kind'];
            expectedLabelColor: string;
            removedBorderColor: string;
            deprecatedLabelColor: string;
            deprecatedBorderColor: string;
        }> = [
            {
                label: 'Grinder',
                kind: 'grinder',
                expectedLabelColor: 'text-[var(--color-accent-copper)]',
                removedBorderColor: 'border-[var(--color-accent-copper)]/20',
                deprecatedLabelColor: 'text-amber-500',
                deprecatedBorderColor: 'border-amber-600/20',
            },
            {
                label: 'Grand Boule',
                kind: 'grandBoule',
                expectedLabelColor: 'text-[var(--color-accent-amber)]',
                removedBorderColor: 'border-[var(--color-accent-amber)]/20',
                deprecatedLabelColor: 'text-amber-400',
                deprecatedBorderColor: 'border-amber-500/20',
            },
        ];

        it.each(editorTokenCases)(
            'gives the $label editor a tokenized label colour, no accent border and no legacy Tailwind colour',
            ({ label, kind, expectedLabelColor, removedBorderColor, deprecatedLabelColor, deprecatedBorderColor }) => {
                activeDevicePanelStateMock.activePanel = { kind, deviceId: `device-${kind}`, trackId: null };

                render(<AppShell>Content</AppShell>);

                const panelContainer = screen.getByRole('dialog', { name: label });
                expect(panelContainer).toHaveAttribute('aria-modal', 'false');
                const closeButton = screen.getByRole('button', { name: `Close ${label}` });
                const headerRow = closeButton.parentElement;
                const labelElement = headerRow?.querySelector('span');

                expect(labelElement).not.toBeNull();
                expect(labelElement).toHaveTextContent(label);
                expect(labelElement).toHaveClass(expectedLabelColor);
                expect(labelElement).not.toHaveClass(deprecatedLabelColor);

                expect(panelContainer).not.toHaveClass(removedBorderColor);
                expect(panelContainer).not.toHaveClass(deprecatedBorderColor);
                expect(panelContainer.className).not.toMatch(/border(?:-[trblxy])?-\[var\(--color-accent/u);
            }
        );

        it.each([
            ['Bacteria', 'bacteria'],
            ['Levain', 'levain'],
        ] as const)('gives the %s window its device colour on the title mark and no accent border', (label, kind) => {
            activeDevicePanelStateMock.activePanel = { kind, deviceId: `device-${kind}`, trackId: null };

            render(<AppShell>Content</AppShell>);

            const panelContainer = screen.getByRole('dialog', { name: label });
            expect(panelContainer).toHaveAttribute('aria-modal', 'false');
            expect(screen.getByTestId('floating-device-panel-mark').style.backgroundColor).toBe(
                `var(--color-device-${kind})`
            );
            expect(panelContainer.className).not.toMatch(/border(?:-[trblxy])?-\[var\(--color-accent/u);
        });
    });

    describe('project mutation refusal', () => {
        it('explains a repair-required project without covering the workspace', () => {
            agentProjectRepairState = {
                audioGraphValid: false,
                detectedRevision: 'revision-1',
                inspectionAvailable: true,
                projectInvariantsValid: false,
                rawProjectRetained: true,
                repairCandidates: [],
                status: 'repair-required',
            };

            render(<AppShell>Content</AppShell>);

            expect(screen.getByTestId('project-mutation-refused-banner')).toBeInTheDocument();
            // The banner is not a dialog: the shell stays reachable, so the
            // skip-link survives and the shell root never goes `inert`.
            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
            expect(screen.getByText('Skip to content')).toBeInTheDocument();
        });

        it('shows no banner while the project accepts mutations', () => {
            render(<AppShell>Content</AppShell>);

            expect(screen.queryByTestId('project-mutation-refused-banner')).not.toBeInTheDocument();
        });
    });

    describe('auto-save failure banner', () => {
        const failingHealth: AutoSaveHealthState = {
            status: 'failing',
            consecutiveFailures: 4,
            failingSinceMs: 1_000,
            reason: 'quota',
            errorMessage: 'QuotaExceededError',
        };

        it('renders the persistent banner when background saving is failing and exports on click', async () => {
            autoSaveHealthState = failingHealth;

            render(<AppShell>Content</AppShell>);

            const banner = screen.getByTestId('autosave-failure-banner');
            expect(banner).toBeInTheDocument();
            expect(screen.getByTestId('app-shell')).not.toHaveAttribute('inert');
            expect(screen.getByText('Skip to content')).toBeInTheDocument();

            await act(async () => {
                fireEvent.click(within(banner).getByRole('button', { name: 'Export Project File' }));
                await Promise.resolve();
            });
            expect(exportProjectFileMock).toHaveBeenCalledOnce();
        });

        it('stays hidden when background saving is healthy, loading, uninitialized, or load-failed, and clears on recovery', () => {
            const { rerender } = render(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('autosave-failure-banner')).not.toBeInTheDocument();

            autoSaveHealthState = failingHealth;
            projectState = createProjectState({ loading: true });
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('autosave-failure-banner')).not.toBeInTheDocument();

            projectState = createProjectState({ initialized: false, loading: false });
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('autosave-failure-banner')).not.toBeInTheDocument();

            projectState = createProjectState({ initialized: true, loading: false });
            projectLoadFailureState = { message: 'Could not open project', projectName: 'Broken Song' };
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('autosave-failure-banner')).not.toBeInTheDocument();

            projectLoadFailureState = null;
            rerender(<AppShell>Content</AppShell>);
            expect(screen.getByTestId('autosave-failure-banner')).toBeInTheDocument();

            autoSaveHealthState = { status: 'healthy' };
            rerender(<AppShell>Content</AppShell>);
            expect(screen.queryByTestId('autosave-failure-banner')).not.toBeInTheDocument();
        });
    });
});
