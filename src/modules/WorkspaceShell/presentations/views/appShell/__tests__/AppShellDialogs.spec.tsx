import { type ReactElement } from 'react';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { Container } from '#/infra/di/Container';
import { logger } from '#/infra/logger/appLogger';
import { setVoiceToggleEventBus } from '#/modules/AiRuntime/useCases';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { defaultOnboardingState, onboardingStore } from '#/modules/Onboarding/stores';

import { TrackDummy } from '../../../../__tests__/TrackDummy';
import { defaultWorkspaceState, workspaceStore } from '../../../../stores/workspaceStore';
import { toggleBranchManager } from '../../../../useCases/togglePanel/panelToggles/toggleBranchManager';
import { setWorkspaceEventBus, type WorkspaceEventBus } from '../../../../useCases/workspaceEventBus';
import { useWorkspaceState } from '../../../hooks/useWorkspaceState';
import { AppShellDialogs, type ShellDialogs, useOnboardingStart, useShellDialogs } from '../AppShellDialogs';

let branchManagerShouldThrow = true;

vi.mock('../../../../useCases/diagnosticReport/buildDiagnosticReport', () => ({
    buildDiagnosticReport: vi.fn(async () => 'Sourdaw Diagnostic Report\nCrashSynth'),
}));

const mockVoiceToggleEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {}),
};

vi.mock('#/modules/CrdtDocument/presentations/views', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/presentations/views')>();
    return {
        ...actual,
        BranchManagerDialog: () => {
            if (branchManagerShouldThrow) {
                throw new Error('branch manager boom');
            }
            return <div data-testid="branch-manager-recovered">Branches recovered</div>;
        },
    };
});

const masterOnlyTrack = (): ReturnType<typeof TrackDummy.create> =>
    TrackDummy.create({
        id: 'master',
        name: 'Master',
        kind: 'master',
        hidden: true,
        clips: [],
        alternatives: [{ id: 'master-alt', name: 'Main', clips: [] }],
        activeAlternativeId: 'master-alt',
    });

const closedShellDialogs: ShellDialogs = {
    allProjectsOpen: false,
    diagnosticReportOpen: false,
    exportOpen: false,
    prefsOpen: false,
    prefsSection: undefined,
    cheatSheetOpen: false,
    anyDialogOpen: false,
    closeAllProjects: () => {},
    openDiagnosticReport: () => {},
    closeDiagnosticReport: () => {},
    closeExport: () => {},
    closePreferences: () => {},
    setCheatSheetOpen: () => {},
};

const BranchManagerHarness = (): ReactElement => {
    const { branchManagerOpen } = useWorkspaceState();

    return (
        <>
            <main data-focus-landmark="" tabIndex={-1}>
                Live workspace
            </main>
            <button type="button" onClick={toggleBranchManager}>
                Open Branches
            </button>
            <AppShellDialogs
                dialogs={closedShellDialogs}
                showAlphaNotice={false}
                showLaunch={false}
                launchExiting={false}
                branchManagerOpen={branchManagerOpen}
            />
        </>
    );
};

describe('useOnboardingStart', () => {
    beforeEach(() => {
        window.localStorage.removeItem('wd:onboarding-completed');
        onboardingStore.set(defaultOnboardingState);
        trackStore.set(defaultTrackState);
    });

    it('starts the tour for a project whose only track is the hidden Master', () => {
        trackStore.set({ ...defaultTrackState, tracks: [masterOnlyTrack()] });

        renderHook(() => useOnboardingStart({ projectInitialized: true, alphaDismissed: true }));

        expect(onboardingStore.value?.active).toBe(true);
    });

    it('starts the tour for a project with recorded or imported material', () => {
        trackStore.set({ ...defaultTrackState, tracks: [TrackDummy.create()] });

        renderHook(() => useOnboardingStart({ projectInitialized: true, alphaDismissed: true }));

        expect(onboardingStore.value?.active).toBe(true);
    });
});

describe('AppShellDialogs BranchManager error boundary', () => {
    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        setVoiceToggleEventBus(mockVoiceToggleEventBus);
        branchManagerShouldThrow = true;
        workspaceStore.set(defaultWorkspaceState);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        cleanup();
        Container.clear();
        workspaceStore.set(defaultWorkspaceState);
        branchManagerShouldThrow = true;
        vi.restoreAllMocks();
    });

    it('contains a BranchManagerDialog render crash in a modal fallback over the live workspace', async () => {
        render(<BranchManagerHarness />);

        fireEvent.click(screen.getByRole('button', { name: 'Open Branches' }));

        const dialog = await screen.findByRole('dialog', { name: "The branch window couldn't be shown." });
        expect(dialog).toHaveAccessibleDescription('Your project is not affected.');
        expect(screen.getByText('branch manager boom')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try Again' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Reload App' })).not.toBeInTheDocument();
        expect(screen.queryByRole('img', { name: 'Sourdaw logo' })).not.toBeInTheDocument();
        expect(document.querySelector('[style*="100vh"]')).not.toBeInTheDocument();
        expect(screen.getByText('Live workspace')).toBeInTheDocument();
    });

    it('closes Branch Manager and restores focus to the opener when Close is clicked', async () => {
        render(<BranchManagerHarness />);

        const opener = screen.getByRole('button', { name: 'Open Branches' });
        opener.focus();
        fireEvent.click(opener);

        await screen.findByRole('dialog', { name: "The branch window couldn't be shown." });

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(workspaceStore.value?.branchManagerOpen).toBe(false);
        expect(screen.queryByRole('dialog', { name: "The branch window couldn't be shown." })).not.toBeInTheDocument();
        await waitFor(() => expect(opener).toHaveFocus());
    });

    it('renders the recovered BranchManagerDialog when reopened after the failure clears', async () => {
        render(<BranchManagerHarness />);

        fireEvent.click(screen.getByRole('button', { name: 'Open Branches' }));
        await screen.findByRole('dialog', { name: "The branch window couldn't be shown." });

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(workspaceStore.value?.branchManagerOpen).toBe(false);

        branchManagerShouldThrow = false;
        fireEvent.click(screen.getByRole('button', { name: 'Open Branches' }));

        expect(await screen.findByTestId('branch-manager-recovered')).toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: "The branch window couldn't be shown." })).not.toBeInTheDocument();
    });
});

function createFakeWorkspaceEventBus(): WorkspaceEventBus & { fire: (event: string, payload?: unknown) => void } {
    const handlersByEvent = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();
    return {
        emit: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, handler: (payload: unknown) => void | Promise<void>) => {
            const set = handlersByEvent.get(event) ?? new Set();
            set.add(handler);
            handlersByEvent.set(event, set);
            return () => {
                handlersByEvent.get(event)?.delete(handler);
            };
        }),
        fire(event: string, payload?: unknown) {
            for (const handler of handlersByEvent.get(event) ?? []) {
                void handler(payload);
            }
        },
    };
}

type SafeStartDiagnosticHarnessProps = {
    readonly onOpenWithoutPlugins?: () => void;
};

const SafeStartDiagnosticHarness = ({
    onOpenWithoutPlugins = vi.fn(),
}: SafeStartDiagnosticHarnessProps): ReactElement => {
    const dialogs = useShellDialogs({
        branchManagerOpen: false,
        commandPaletteOpen: false,
        showAlphaNotice: false,
        isProjectLoading: false,
        showLaunch: false,
        onboardingActive: false,
        hasLoadFailure: false,
        hasSafeStartPrompt: true,
    });

    return (
        <AppShellDialogs
            dialogs={dialogs}
            showAlphaNotice={false}
            showLaunch={false}
            launchExiting={false}
            branchManagerOpen={false}
            safeStartPrompt={{
                reason: 'crash',
                loadingPlugins: [{ instanceId: 'inst-1', pluginId: 'vst3:crash', pluginName: 'CrashSynth' }],
            }}
            safeStartChoice={{
                onOpenWithoutPlugins,
                onOpenWithoutCrashingPlugins: vi.fn(),
                onOpenNormally: vi.fn(),
                onGoToStartScreen: vi.fn(),
            }}
        />
    );
};

describe('AppShellDialogs diagnostic report integration', () => {
    let bus: ReturnType<typeof createFakeWorkspaceEventBus>;

    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        setVoiceToggleEventBus(mockVoiceToggleEventBus);
        bus = createFakeWorkspaceEventBus();
        setWorkspaceEventBus(bus);
    });

    afterEach(() => {
        cleanup();
        Container.clear();
        vi.clearAllMocks();
    });

    it('opens DiagnosticReportDialog on dialog.openDiagnosticReport and updates anyDialogOpen', () => {
        const { result } = renderHook(() =>
            useShellDialogs({
                branchManagerOpen: false,
                commandPaletteOpen: false,
                showAlphaNotice: false,
                isProjectLoading: false,
                showLaunch: false,
                onboardingActive: false,
                hasLoadFailure: false,
            })
        );

        expect(result.current.diagnosticReportOpen).toBe(false);
        expect(result.current.anyDialogOpen).toBe(false);

        act(() => {
            bus.fire('dialog.openDiagnosticReport');
        });

        expect(result.current.diagnosticReportOpen).toBe(true);
        expect(result.current.anyDialogOpen).toBe(true);

        act(() => {
            result.current.closeDiagnosticReport();
        });

        expect(result.current.diagnosticReportOpen).toBe(false);
        expect(result.current.anyDialogOpen).toBe(false);
    });

    it('opens DiagnosticReportDialog from SafeStartDialog and returns to SafeStartDialog on close', async () => {
        const onOpenWithoutPlugins = vi.fn();
        render(<SafeStartDiagnosticHarness onOpenWithoutPlugins={onOpenWithoutPlugins} />);

        expect(screen.getByRole('dialog', { name: 'Safe Start' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Save diagnostic report…' }));

        expect(await screen.findByRole('dialog', { name: 'Diagnostic Report' })).toBeInTheDocument();
        expect(await screen.findByRole('textbox', { name: 'Diagnostic report preview' })).toHaveValue(
            'Sourdaw Diagnostic Report\nCrashSynth'
        );

        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(screen.queryByRole('dialog', { name: 'Diagnostic Report' })).not.toBeInTheDocument();
        expect(screen.getByRole('dialog', { name: 'Safe Start' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Open without plug-ins' }));
        expect(onOpenWithoutPlugins).toHaveBeenCalledTimes(1);
    });
});
