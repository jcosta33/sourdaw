import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';
import { openAllProjectsDialog } from '#/modules/WorkspaceShell/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { renameArrangement } from '../../../useCases/arrangement/renameArrangement';
import { pickFiles } from '../../../useCases/fileDialog';
import { offerBackupRecoveryForFailedOpen } from '../../../useCases/projectBackups/offerBackupRecoveryForFailedOpen';
import { applyImportedProjectData } from '../../../useCases/projectPersistence/fileIO/applyImportedProjectData';
import { buildPortableSourdawFile } from '../../../useCases/projectPersistence/helpers/__tests__/buildPortableSourdawFile';
import { newProject } from '../../../useCases/projectPersistence/newProject';
import { openProjectDirectoryFromPicker } from '../../../useCases/projectPersistence/openProjectDirectoryFromPicker';
import { pendingProjectReplacements } from '../../../useCases/projectPersistence/pendingProjectReplacements';
import { saveProject } from '../../../useCases/projectPersistence/saveProject/saveProject';
import { loadRecentProject } from '../../../useCases/recentProjects/loadRecentProject';
import { removeFromRecentProjects } from '../../../useCases/recentProjects/removeFromRecentProjects';
import { RecentProjectsMenu } from '../RecentProjectsMenu';

const mocks = vi.hoisted(() => ({
    projectStoreValue: { value: null as { dirty: boolean; createdAt?: number; projectId?: string } | null },
    recentEntries: [] as { key: string; name: string; updatedAt: number; projectId?: string }[],
    abandonImport: vi.fn(),
}));
const onRename = vi.hoisted(() => vi.fn());
const openBrowserProjectTab = vi.hoisted(() => vi.fn());
const toggleBranchManager = vi.hoisted(() => vi.fn());

vi.mock('../../../stores/projectStore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../stores/projectStore')>()),
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        getSnapshot: () => mocks.projectStoreValue.value,
        subscribeReact: vi.fn(() => () => undefined),
        set: vi.fn(),
    },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

// The Don't Save dialog's answer; Cancel unless a case chooses otherwise.
vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: vi.fn(),
}));

vi.mock('../../../useCases/arrangement/renameArrangement', () => ({
    renameArrangement: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({ createBuffer: vi.fn() }),
}));

vi.mock('../../../useCases/recentProjects/loadRecentProject', () => ({
    loadRecentProject: vi.fn(),
}));

vi.mock('../../../useCases/recentProjects/removeFromRecentProjects', () => ({
    removeFromRecentProjects: vi.fn(),
}));

vi.mock('../../../useCases/recentProjects/helpers', () => ({
    getRecentProjects: vi.fn(() => mocks.recentEntries),
}));

vi.mock('../../../useCases/projectBackups/offerBackupRecoveryForFailedOpen', () => ({
    offerBackupRecoveryForFailedOpen: vi.fn(),
}));

vi.mock('../../../useCases/projectPersistence/newProject', () => ({
    newProject: vi.fn(),
}));

vi.mock('../../../useCases/projectPersistence/openProjectDirectoryFromPicker', () => ({
    openProjectDirectoryFromPicker: vi.fn(),
}));

vi.mock('../../../useCases/projectPersistence/saveProject/saveProject', () => ({
    saveProject: vi.fn(),
}));

// The menu's import runs the real route, so a withdrawal is observed where the
// route reads the file and hands the data over.
vi.mock('../../../useCases/fileDialog', () => ({
    pickFiles: vi.fn(),
}));

vi.mock('../../../useCases/projectPersistence/helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: vi.fn(() => ({
        isCurrent: () => true,
        canActivate: () => true,
        abandon: mocks.abandonImport,
    })),
}));

vi.mock('../../../useCases/projectPersistence/fileIO/applyImportedProjectData', () => ({
    applyImportedProjectData: vi.fn(),
}));

vi.mock('../../../useCases/projectPersistence/fileIO/exportProjectFile', () => ({
    exportProjectFile: vi.fn(),
}));

vi.mock('#/modules/WorkspaceShell/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/WorkspaceShell/useCases')>()),
    openAllProjectsDialog: vi.fn(),
    openExportDialog: vi.fn(),
    openBrowserProjectTab,
    toggleBranchManager,
}));

// Mock UI components
vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/tooltip', () => ({
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipContent: () => null,
    TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('../TemplateChooser', () => ({
    TemplateChooser: ({ open }: { open: boolean }) =>
        open ? <div data-testid="template-chooser">Template Chooser</div> : null,
}));

vi.mock('../ProjectBackupsDialog', () => ({
    ProjectBackupsDialog: ({ open }: { open: boolean }) =>
        open ? <div role="dialog" aria-label="Automatic Backups" /> : null,
}));

const projectMenu = (
    <RecentProjectsMenu name="Song" shortcuts={{ save: '⌘ S', exportAudio: '⌘ ⇧ E' }} onRename={onRename} />
);

// Radix opens a dropdown on pointer down, as a real press does.
const openProjectMenu = (): void => {
    fireEvent.pointerDown(screen.getByTestId('project-name'), { pointerId: 1, button: 0 });
};

const openRecent = (): void => {
    openProjectMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Recent' }));
};

describe('RecentProjectsMenu', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectStoreValue.value = null;
        mocks.recentEntries = [
            { key: 'proj-1', name: 'Project One', updatedAt: Date.now() - 100000 },
            { key: 'proj-2', name: 'Project Two', updatedAt: Date.now() - 200000 },
            { key: 'sourdaw:project:1700000000000', name: 'Open Project', updatedAt: Date.now() - 300000 },
        ];
        vi.mocked(confirmUser).mockResolvedValue(false);
        branchStore.set(branchListFixture());
    });

    it('should render without crashing', () => {
        render(projectMenu);
        expect(screen.getByLabelText(/Project menu/i)).toBeInTheDocument();
    });

    it('renders as the key that holds the project name, with its chevron', () => {
        render(projectMenu);

        const trigger = screen.getByTestId('project-name');

        expect(trigger).toHaveAccessibleName('Project menu: Song');
        expect(trigger).toHaveTextContent('Song');
        expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
        expect(trigger).toContainElement(screen.getByTestId('project-menu-chevron'));
    });

    it('should show menu when button is clicked', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByRole('menu')).toBeInTheDocument();
    });

    it('sizes the project menu to 236px so every entry fits', () => {
        render(projectMenu);
        openProjectMenu();

        expect(screen.getByRole('menu')).toHaveClass('w-[236px]');
    });

    it('keeps the project menu scrollable within the renderer height', () => {
        render(projectMenu);
        openProjectMenu();

        expect(screen.getByRole('menu')).toHaveClass(
            'max-h-[calc(100vh-3rem)]',
            'overflow-y-auto',
            'overscroll-contain'
        );
    });

    it('keeps the open Recent submenu within the height Radix gives it', () => {
        render(projectMenu);
        openRecent();

        const submenu = screen.getByRole('menu', { name: 'Recent' });
        expect(submenu).toHaveClass('max-h-(--radix-dropdown-menu-content-available-height)', 'overflow-y-auto');
        expect(submenu).not.toHaveClass('max-h-[calc(100vh-3rem)]');
    });

    it('left-aligns menu rows that do not carry a trailing shortcut', () => {
        render(projectMenu);
        openProjectMenu();

        const labels = [
            'New Project',
            'New from Template…',
            'Load Demo Project…',
            'Export Project File…',
            'Import Project File…',
        ];
        for (const label of labels) {
            expect(screen.getByRole('menuitem', { name: label })).toHaveClass('justify-start');
        }
    });

    it('should render New Project option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/New Project/i)).toBeInTheDocument();
    });

    it('should render New from Template option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/New from Template/i)).toBeInTheDocument();
    });

    it('should render Load Demo Project option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/Load Demo Project/i)).toBeInTheDocument();
    });

    it('should render Save option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/Save/i)).toBeInTheDocument();
    });

    it('should render Export Audio option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/Export Audio/i)).toBeInTheDocument();
    });

    it('should render Export Project File option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/Export Project File/i)).toBeInTheDocument();
    });

    it('should render Import Project File option', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        expect(screen.getByText(/Import Project File/i)).toBeInTheDocument();
    });

    it('opens the project folder picker when the browser supports it', () => {
        vi.stubGlobal('showDirectoryPicker', vi.fn());
        try {
            render(projectMenu);
            openProjectMenu();
            fireEvent.click(screen.getByRole('menuitem', { name: 'Open Project Folder…' }));
            expect(openProjectDirectoryFromPicker).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('should display recent projects section', () => {
        render(projectMenu);
        openRecent();
        expect(screen.getByText('Recent', { selector: '[role="menuitem"]' })).toBeInTheDocument();
        expect(screen.getByText('Project One')).toBeInTheDocument();
        expect(screen.getByText('Project Two')).toBeInTheDocument();
    });

    it('shows the Save and Export Audio shortcut hints in the tertiary text colour', () => {
        render(projectMenu);
        const button = screen.getByLabelText(/Project menu/i);
        fireEvent.pointerDown(button, { pointerId: 1, button: 0 });
        for (const hint of ['⌘ S', '⌘ ⇧ E']) {
            const keycap = screen.getByText(hint);
            expect(keycap).toHaveClass('text-text-tertiary');
            expect(keycap).not.toHaveClass('text-muted-foreground/60');
        }
    });

    it('awaits the pre-switch save before starting a new project', async () => {
        let resolveSave: ((value: boolean) => void) | undefined;
        vi.mocked(saveProject).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveSave = resolve;
                })
        );
        vi.mocked(newProject).mockResolvedValue(true);

        render(projectMenu);
        openProjectMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));

        await waitFor(() => expect(saveProject).toHaveBeenCalledOnce());
        expect(newProject).not.toHaveBeenCalled();

        resolveSave?.(true);
        await waitFor(() => expect(newProject).toHaveBeenCalledOnce());
    });

    it('keeps the project open when the user cancels after the pre-switch save fails', async () => {
        mocks.projectStoreValue.value = { dirty: true, createdAt: 1 };
        vi.mocked(saveProject).mockResolvedValue(false);
        vi.mocked(newProject).mockResolvedValue(true);

        render(projectMenu);
        openProjectMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));

        await waitFor(() => expect(confirmUser).toHaveBeenCalledOnce());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(saveProject).toHaveBeenCalledOnce();
        expect(newProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    // A project that cannot be saved must not trap the user: Don't Save
    // replaces it as a discard, so nothing saves the outgoing project again.
    it("starts the new project as a discard when the user chose Don't Save after a failed save", async () => {
        mocks.projectStoreValue.value = { dirty: true, createdAt: 1 };
        vi.mocked(saveProject).mockResolvedValue(false);
        vi.mocked(confirmUser).mockResolvedValue(true);
        vi.mocked(newProject).mockResolvedValue(true);

        render(projectMenu);
        openProjectMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));

        await waitFor(() =>
            expect(newProject).toHaveBeenCalledWith(undefined, expect.objectContaining({ outgoingProject: 'discard' }))
        );
        expect(saveProject).toHaveBeenCalledOnce();
    });

    it.each([
        ['New Project', () => fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }))],
        [
            'a Recent entry',
            () => {
                fireEvent.click(screen.getByRole('menuitem', { name: 'Recent' }));
                fireEvent.click(screen.getByText('Project One'));
            },
        ],
    ])(
        'keeps the project when the pre-save fails and the user cancels deleting branches from %s',
        async (_route, choose) => {
            mocks.projectStoreValue.value = { dirty: false, createdAt: 1 };
            branchStore.set(branchListFixture('Idea'));
            vi.mocked(saveProject).mockResolvedValue(false);
            const answer = Promise.withResolvers<boolean>();
            vi.mocked(confirmUser).mockReturnValueOnce(answer.promise);

            render(projectMenu);
            openProjectMenu();
            choose();

            await waitFor(() =>
                expect(confirmUser).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Delete branch' }))
            );
            await act(async () => {
                answer.resolve(false);
                await answer.promise;
            });
            expect(newProject).not.toHaveBeenCalled();
            expect(loadRecentProject).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalled();
        }
    );

    it('switches without prompting when the pre-save succeeds cleanly with other branches open', async () => {
        mocks.projectStoreValue.value = { dirty: false, createdAt: 1 };
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(newProject).mockResolvedValue(true);

        render(projectMenu);
        openProjectMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));

        await waitFor(() => expect(newProject).toHaveBeenCalledOnce());
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it("opens the recent project as a discard when the user chose Don't Save after a failed save", async () => {
        mocks.projectStoreValue.value = { dirty: true, createdAt: 1 };
        vi.mocked(saveProject).mockResolvedValue(false);
        vi.mocked(confirmUser).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('committed');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));

        await waitFor(() =>
            expect(loadRecentProject).toHaveBeenCalledWith(
                'proj-1',
                expect.objectContaining({ outgoingProject: 'discard' })
            )
        );
    });

    // Issue 3694: a save can resolve true while the project is still dirty —
    // a plugin state capture rejected before commit warns and keeps that edit
    // out of project truth. Replacing the project over it would destroy the
    // edit, so the transition must refuse even though the save resolved.
    it('refuses the new-project transition when the save resolved but left the project dirty', async () => {
        mocks.projectStoreValue.value = { dirty: true };
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(newProject).mockResolvedValue(true);

        render(projectMenu);
        openProjectMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));

        await waitFor(() => expect(saveProject).toHaveBeenCalledOnce());
        await Promise.resolve();
        await Promise.resolve();
        expect(newProject).not.toHaveBeenCalled();
    });

    it('refuses the recent-project load when the save resolved but left the project dirty', async () => {
        mocks.projectStoreValue.value = { dirty: true };
        vi.mocked(saveProject).mockResolvedValue(true);

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));

        await waitFor(() => expect(saveProject).toHaveBeenCalledOnce());
        await Promise.resolve();
        await Promise.resolve();
        expect(loadRecentProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('awaits the pre-switch save, then notifies and prunes a definitively missing recent entry', async () => {
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('not-found');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));

        await waitFor(() => expect(saveProject).toHaveBeenCalledOnce());
        await waitFor(() =>
            expect(loadRecentProject).toHaveBeenCalledWith(
                'proj-1',
                expect.objectContaining({ outgoingProject: 'save-closed-takes' })
            )
        );
        expect(confirmUser).not.toHaveBeenCalled();
        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith(
                'Could not find "Project One" — removing it from recent projects.',
                'error'
            )
        );
        expect(removeFromRecentProjects).toHaveBeenCalledWith('proj-1');
    });

    it('notifies without pruning on a transient load failure', async () => {
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('failed');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));

        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith('Could not open "Project One" — see logs for details.', 'error')
        );
        expect(removeFromRecentProjects).not.toHaveBeenCalled();
    });

    it('does nothing when the load is superseded by a newer transition', async () => {
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('aborted');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));

        await waitFor(() => expect(loadRecentProject).toHaveBeenCalledWith('proj-1', expect.anything()));
        expect(notifyUser).not.toHaveBeenCalled();
        expect(removeFromRecentProjects).not.toHaveBeenCalled();
    });

    // The open project's Recent entry would otherwise run the pre-save, read the
    // named project before a closing take's own save lands, and hydrate that
    // stale read over the session (#5536). Opening the open project is a no-op.
    it('keeps the session untouched when the chosen entry is the project that is open', async () => {
        mocks.projectStoreValue.value = { dirty: false, createdAt: 1_700_000_000_000 };
        vi.mocked(saveProject).mockResolvedValue(true);

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Open Project'));

        await Promise.resolve();
        await Promise.resolve();
        expect(saveProject).not.toHaveBeenCalled();
        expect(loadRecentProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    // The store still holds the open project while a replacement is pending, so
    // choosing the open project then must withdraw the pending replacement
    // instead of leaving the session in the project chosen first (#5536).
    it('keeps the open project when its entry is chosen while another replacement is saving', async () => {
        mocks.projectStoreValue.value = { dirty: false, createdAt: 1_700_000_000_000 };
        const saves: ((saved: boolean) => void)[] = [];
        vi.mocked(saveProject).mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    saves.push(resolve);
                })
        );

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));
        await waitFor(() => expect(saveProject).toHaveBeenCalledTimes(1));

        openRecent();
        fireEvent.click(screen.getByText('Open Project'));
        for (const resolve of saves) {
            resolve(true);
        }

        await waitFor(() => expect(vi.mocked(saveProject).mock.results).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(loadRecentProject).not.toHaveBeenCalled();
        expect(saveProject).toHaveBeenCalledTimes(1);
    });

    it('opens a distinct saved project sharing createdAt without saving over it (#8460)', async () => {
        mocks.projectStoreValue.value = {
            dirty: false,
            createdAt: 1_700_000_000_000,
            projectId: '11111111-1111-4111-8111-111111111111',
        };
        mocks.recentEntries = [
            {
                key: 'sourdaw:project:1700000000000',
                name: 'Saved Collision Project',
                updatedAt: Date.now() - 1000,
                projectId: '22222222-2222-4222-8222-222222222222',
            },
        ];
        vi.mocked(loadRecentProject).mockResolvedValue('committed');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Saved Collision Project'));

        await waitFor(() =>
            expect(loadRecentProject).toHaveBeenCalledWith(
                'sourdaw:project:1700000000000',
                expect.objectContaining({ outgoingProject: 'discard' })
            )
        );
        expect(saveProject).not.toHaveBeenCalled();
    });

    it('withdraws a replacement already reading its project when the open project is chosen', async () => {
        mocks.projectStoreValue.value = { dirty: false, createdAt: 1_700_000_000_000 };
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('aborted');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));
        await waitFor(() => expect(loadRecentProject).toHaveBeenCalledTimes(1));
        const options = vi.mocked(loadRecentProject).mock.calls[0]?.[1];
        expect(options?.shouldProceed?.()).toBe(true);

        openRecent();
        fireEvent.click(screen.getByText('Open Project'));

        expect(options?.shouldProceed?.()).toBe(false);
        expect(loadRecentProject).toHaveBeenCalledTimes(1);
    });

    it('still opens a different project chosen while another replacement is saving', async () => {
        mocks.projectStoreValue.value = { dirty: false, createdAt: 1_700_000_000_000 };
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValue('committed');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Project One'));
        await waitFor(() => expect(loadRecentProject).toHaveBeenCalledTimes(1));
        const options = vi.mocked(loadRecentProject).mock.calls[0]?.[1];

        openRecent();
        fireEvent.click(screen.getByText('Project Two'));

        expect(options?.shouldProceed?.()).toBe(true);
        await waitFor(() => expect(loadRecentProject).toHaveBeenCalledWith('proj-2', expect.anything()));
    });

    // On main a later Recent load superseded a pending New, so the last choice
    // won; the open project's entry starts no load, so it has to withdraw every
    // kind of pending replacement, not only Recent loads.
    describe('when the open project is chosen while another kind of replacement is pending', () => {
        beforeEach(() => {
            mocks.projectStoreValue.value = { dirty: false, createdAt: 1_700_000_000_000 };
        });

        const chooseOpenProject = (): void => {
            openRecent();
            fireEvent.click(screen.getByText('Open Project'));
        };

        it('does not start New Project once its pre-save finishes', async () => {
            const save = Promise.withResolvers<boolean>();
            vi.mocked(saveProject).mockReturnValueOnce(save.promise);

            render(projectMenu);
            openProjectMenu();
            fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));
            await waitFor(() => expect(saveProject).toHaveBeenCalledOnce());

            chooseOpenProject();
            save.resolve(true);

            // A macrotask turn lets the route's continuation run to its end.
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(newProject).not.toHaveBeenCalled();
            expect(loadRecentProject).not.toHaveBeenCalled();
        });

        it('hands New Project a continuation check that the choice turns false', async () => {
            vi.mocked(saveProject).mockResolvedValue(true);
            const creation = Promise.withResolvers<boolean>();
            vi.mocked(newProject).mockReturnValueOnce(creation.promise);

            render(projectMenu);
            openProjectMenu();
            fireEvent.click(screen.getByRole('menuitem', { name: /New Project/i }));
            await waitFor(() => expect(newProject).toHaveBeenCalledOnce());
            const options = vi.mocked(newProject).mock.calls[0]?.[1];
            expect(options?.shouldProceed?.()).toBe(true);

            chooseOpenProject();

            expect(options?.shouldProceed?.()).toBe(false);
            expect(loadRecentProject).not.toHaveBeenCalled();
            creation.resolve(false);
        });

        it('does not hand over a file import whose bundle read finishes after the choice', async () => {
            vi.mocked(saveProject).mockResolvedValue(true);
            vi.mocked(applyImportedProjectData).mockResolvedValue(false);
            const file = await buildPortableSourdawFile({
                version: 2,
                meta: {
                    projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                    name: 'Imported',
                    createdAt: 1,
                    updatedAt: 1,
                    keyRoot: 0,
                    scaleName: 'Major',
                    tuning: { name: '12-TET', frequencies: [] },
                },
                arrangement: { tracks: [] },
            });
            const read = Promise.withResolvers<void>();
            let readingFirstSlice = false;
            const originalSlice = file.slice.bind(file);
            const sliceSpy = vi.spyOn(file, 'slice').mockImplementation((...args) => {
                const blob = originalSlice(...args);
                if (!readingFirstSlice) {
                    readingFirstSlice = true;
                    const originalArrayBuffer = blob.arrayBuffer.bind(blob);
                    vi.spyOn(blob, 'arrayBuffer').mockImplementation(async () => {
                        await read.promise;
                        return originalArrayBuffer();
                    });
                }
                return blob;
            });
            vi.mocked(pickFiles).mockResolvedValue([file]);

            render(projectMenu);
            openProjectMenu();
            fireEvent.click(screen.getByRole('menuitem', { name: /Import Project File/i }));
            await waitFor(() => expect(sliceSpy).toHaveBeenCalledOnce());

            chooseOpenProject();
            read.resolve();

            await waitFor(() => expect(mocks.abandonImport).toHaveBeenCalledOnce());
            expect(applyImportedProjectData).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(loadRecentProject).not.toHaveBeenCalled();
        });
    });

    it('always shows All projects… even when Recent is empty and opens the dialog', () => {
        mocks.recentEntries = [];

        render(projectMenu);
        openRecent();

        const item = screen.getByTestId('menu-all-projects');
        expect(item).toHaveTextContent('All projects…');
        fireEvent.click(item);
        expect(openAllProjectsDialog).toHaveBeenCalledTimes(1);
    });

    it('removes only the entry whose remove button is clicked, clarifies it stays under All projects, and does not load it', () => {
        // Choosing a row captures a pending replacement synchronously, before any await, so it observes the load route.
        const captureReplacement = vi.spyOn(pendingProjectReplacements, 'capture');
        render(projectMenu);
        openRecent();

        const removeButton = screen.getByRole('button', {
            name: 'Remove Project One from recent projects — stays under All projects',
        });
        expect(removeButton).toHaveAttribute('title', 'Remove from Recent — stays under All projects');
        fireEvent.click(removeButton);

        expect(removeFromRecentProjects).toHaveBeenCalledTimes(1);
        expect(removeFromRecentProjects).toHaveBeenCalledWith('proj-1');
        expect(notifyUser).toHaveBeenCalledWith(
            'Removed "Project One" from Recent. It stays under All projects.',
            'info'
        );
        expect(captureReplacement).not.toHaveBeenCalled();
        expect(loadRecentProject).not.toHaveBeenCalled();
        captureReplacement.mockRestore();
    });

    describe('keyboard navigation', () => {
        const openWithKeyboard = async (): Promise<HTMLElement[]> => {
            render(projectMenu);
            const trigger = screen.getByTestId('project-name');
            trigger.focus();
            fireEvent.keyDown(trigger, { key: 'Enter' });
            const items = await screen.findAllByRole('menuitem');
            await waitFor(() => {
                expect(document.activeElement).toBe(items[0]);
            });
            return items;
        };

        // Radix moves roving focus on the next tick, so each key is awaited through its focus result.
        const pressAndExpectFocus = async (key: string, expected: HTMLElement | undefined): Promise<void> => {
            fireEvent.keyDown(document.activeElement ?? document.body, { key });
            await waitFor(() => {
                expect(document.activeElement).toBe(expected);
            });
        };

        it('moves focus between items with the arrow keys and wraps at the ends', async () => {
            const items = await openWithKeyboard();
            const last = items[items.length - 1];

            await pressAndExpectFocus('ArrowDown', items[1]);
            await pressAndExpectFocus('ArrowDown', items[2]);
            await pressAndExpectFocus('ArrowUp', items[1]);
            await pressAndExpectFocus('ArrowUp', items[0]);
            await pressAndExpectFocus('ArrowUp', last);
            await pressAndExpectFocus('ArrowDown', items[0]);
            expect(document.activeElement).toBe(items[0]);
        });

        it('jumps to the last and first item with End and Home', async () => {
            const items = await openWithKeyboard();

            await pressAndExpectFocus('End', items[items.length - 1]);
            await pressAndExpectFocus('Home', items[0]);
            expect(document.activeElement).toBe(items[0]);
        });

        const openRecentWithKeyboard = async (): Promise<HTMLElement[]> => {
            await openWithKeyboard();
            const recent = screen.getByRole('menuitem', { name: 'Recent' });
            act(() => recent.focus());
            fireEvent.keyDown(recent, { key: 'ArrowRight' });
            const submenu = await screen.findByRole('menu', { name: 'Recent' });
            return within(submenu).getAllByRole('menuitem');
        };

        /** Makes the removal take the entry off the list, so its row leaves the submenu. */
        const dropRemovedEntry = (): void => {
            vi.mocked(removeFromRecentProjects).mockImplementationOnce((key) => {
                mocks.recentEntries = mocks.recentEntries.filter((entry) => entry.key !== key);
                return true;
            });
        };

        it.each([
            { only: 'last', row: 3, next: 2, expected: 'the previous row' },
            { only: 'only', row: 1, next: 0, expected: 'All projects' },
        ])('moves focus to $expected when the $only entry is removed', async ({ only, row, next }) => {
            if (only === 'only') {
                mocks.recentEntries = mocks.recentEntries.slice(0, 1);
            }
            dropRemovedEntry();
            const items = await openRecentWithKeyboard();
            items[row]?.focus();

            fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Delete' });

            expect(items[row]).not.toBeInTheDocument();
            expect(items[next]).toHaveFocus();
        });

        it('removes a recent project with Backspace without opening it', async () => {
            dropRemovedEntry();
            const items = await openRecentWithKeyboard();
            const recent = items.find((item) => item.textContent?.includes('Project Two'));
            recent?.focus();

            fireEvent.keyDown(recent ?? document.body, { key: 'Backspace' });

            expect(removeFromRecentProjects).toHaveBeenCalledWith('proj-2');
            expect(loadRecentProject).not.toHaveBeenCalled();
            expect(items[3]).toHaveFocus();
        });

        it('removes a recent project with Delete without opening it', async () => {
            dropRemovedEntry();
            const items = await openRecentWithKeyboard();
            const recent = items.find((item) => item.textContent?.includes('Project One'));
            expect(recent).toBeDefined();
            recent?.focus();

            fireEvent.keyDown(recent ?? document.body, { key: 'Delete' });

            expect(removeFromRecentProjects).toHaveBeenCalledWith('proj-1');
            expect(notifyUser).toHaveBeenCalledWith(
                'Removed "Project One" from Recent. It stays under All projects.',
                'info'
            );
            expect(loadRecentProject).not.toHaveBeenCalled();
            expect(items[2]).toHaveFocus();
        });
    });

    it('saves the arrangement name being typed when a press outside closes the menu', async () => {
        render(projectMenu);
        openProjectMenu();
        const row = screen.getByRole('menuitem', { name: /^Arrangement: / });
        act(() => row.focus());
        fireEvent.keyDown(row, { key: 'ArrowRight' });
        const submenu = await screen.findByRole('menu', { name: 'Arrangement menu' });
        fireEvent.click(within(submenu).getByRole('menuitem', { name: /^Rename / }));
        const field = within(submenu).getByRole('textbox', { name: 'Arrangement name' });
        fireEvent.change(field, { target: { value: 'Outro' } });
        // The menu starts listening for outside presses a tick after it opens, so press until it hears one.
        // jsdom runs no close animation, so the field leaves with the menu at once.
        await waitFor(() => {
            fireEvent.pointerDown(document.body, { button: 0 });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        });

        expect(renameArrangement).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'Outro');
    });

    it('lists the entries in the drawn order', () => {
        vi.stubGlobal('showDirectoryPicker', vi.fn());
        try {
            render(projectMenu);
            openProjectMenu();

            expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
                'New Project',
                'New from Template…',
                'Load Demo Project…',
                'Recent',
                'Save⌘ S',
                'Rename…',
                'Project Settings…',
                'Branch Manager…',
                'Automatic Backups…',
                'Export Audio…⌘ ⇧ E',
                'Export Project File…',
                'Import Project File…',
                'Open Project Folder…',
                expect.stringMatching(/^Arrangement: /),
            ]);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it.each([
        { entry: 'Project Settings…', useCase: openBrowserProjectTab },
        { entry: 'Branch Manager…', useCase: toggleBranchManager },
        { entry: /^Save/, useCase: vi.mocked(saveProject) },
    ])('reaches the use case behind $entry', ({ entry, useCase }) => {
        vi.mocked(saveProject).mockResolvedValue(true);
        render(projectMenu);
        openProjectMenu();

        fireEvent.click(screen.getByRole('menuitem', { name: entry }));

        expect(useCase).toHaveBeenCalledOnce();
    });

    it('opens the Automatic Backups dialog from the menu', () => {
        render(projectMenu);
        openProjectMenu();

        fireEvent.click(screen.getByRole('menuitem', { name: 'Automatic Backups…' }));

        expect(screen.getByRole('dialog', { name: 'Automatic Backups' })).toBeInTheDocument();
    });

    it('offers verified backup recovery when opening a Recent project with a projectId fails', async () => {
        mocks.recentEntries = [
            {
                key: 'proj-damaged',
                name: 'Damaged Recent',
                updatedAt: Date.now() - 10_000,
                projectId: '33333333-3333-4333-8333-333333333333',
            },
        ];
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(loadRecentProject).mockResolvedValueOnce('failed');
        vi.mocked(offerBackupRecoveryForFailedOpen).mockResolvedValueOnce('recovered');

        render(projectMenu);
        openRecent();
        fireEvent.click(screen.getByText('Damaged Recent'));

        await waitFor(() =>
            expect(offerBackupRecoveryForFailedOpen).toHaveBeenCalledWith(
                expect.objectContaining({
                    projectId: '33333333-3333-4333-8333-333333333333',
                    projectName: 'Damaged Recent',
                    shouldContinue: expect.any(Function),
                })
            )
        );
        expect(notifyUser).toHaveBeenCalledWith('Opened a backup copy of "Damaged Recent".', 'info');
    });
});
