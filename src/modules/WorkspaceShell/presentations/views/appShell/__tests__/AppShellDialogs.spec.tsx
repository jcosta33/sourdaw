import { type ReactElement } from 'react';

import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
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
import { useWorkspaceState } from '../../../hooks/useWorkspaceState';
import { AppShellDialogs, type ShellDialogs, useOnboardingStart } from '../AppShellDialogs';

let branchManagerShouldThrow = true;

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
