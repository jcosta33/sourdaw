import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import { branchStore } from '#/modules/CrdtDocument/stores';
import { isModalSurfaceOpen } from '#/utils/UI/modalSurfaces';

import { setWorkspaceEventBus, type WorkspaceEventBus } from '../../../useCases/workspaceEventBus';
import { LaunchScreen } from '../LaunchScreen';

type TemplateFixture = { id: string; name: string; description: string; category: string };
type RecentProjectFixture = { key: string; name: string; updatedAt: number };
type StoredProjectFixture =
    | {
          readonly status: 'readable';
          readonly key: string;
          readonly name: string;
          readonly createdAt: number;
          readonly updatedAt: number;
          readonly projectId?: string;
      }
    | { readonly status: 'unreadable'; readonly key: string; readonly label: string };
const mocks = vi.hoisted(() => ({
    createFromTemplate: vi.fn(),
    executeUserAppAction: vi.fn(),
    getRecentProjects: vi.fn((): RecentProjectFixture[] => []),
    getPreviewLoop: vi.fn(() => undefined),
    getTemplates: vi.fn((): TemplateFixture[] => []),
    importDroppedLaunchFiles: vi.fn(),
    confirmUser: vi.fn<() => Promise<boolean>>(),
    listStoredProjects: vi.fn(async (): Promise<readonly StoredProjectFixture[]> => []),
    loadRecentProject: vi.fn(),
    newProject: vi.fn(),
    notifyUser: vi.fn(),
    pickAndImportDawProject: vi.fn(),
}));

type EventHandler = (payload: unknown) => void | Promise<void>;
const createFakeWorkspaceEventBus = (): WorkspaceEventBus & { fire: (event: string, payload?: unknown) => void } => {
    const handlersByEvent = new Map<string, Set<EventHandler>>();
    return {
        emit: vi.fn().mockResolvedValue(undefined),
        on: vi.fn((event: string, handler: EventHandler) => {
            const set = handlersByEvent.get(event) ?? new Set<EventHandler>();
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
};

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/DawInterchange/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/DawInterchange/useCases')>()),
    pickAndImportDawProject: mocks.pickAndImportDawProject,
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    createFromTemplate: mocks.createFromTemplate,
    getRecentProjects: mocks.getRecentProjects,
    getPreviewLoop: mocks.getPreviewLoop,
    getTemplates: mocks.getTemplates,
    listStoredProjects: mocks.listStoredProjects,
    loadRecentProject: mocks.loadRecentProject,
    newProject: mocks.newProject,
}));

vi.mock('../../../useCases/importDroppedLaunchFiles', () => ({
    importDroppedLaunchFiles: mocks.importDroppedLaunchFiles,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));

vi.mock('../Transport/UnlitTitleStrip', () => ({
    UnlitTitleStrip: () => <div data-testid="title-strip" />,
}));

/** Main, open, followed by one unopened branch for each name. */
const branchListFixture = (...names: string[]) => ({
    activeBranchId: 'main',
    branches: ['Main', ...names].map((name) => ({
        branchId: name.toLowerCase(),
        name,
        rootDocId: name === 'Main' ? 'root' : `branch_${name}`,
        sourceBranchId: name === 'Main' ? null : 'main',
        createdAt: 100,
        createdFromHeads: [],
        note: '',
    })),
});

describe('LaunchScreen', () => {
    let eventBus: ReturnType<typeof createFakeWorkspaceEventBus>;

    beforeEach(() => {
        Container.clear();
        vi.clearAllMocks();
        branchStore.set(branchListFixture());
        eventBus = createFakeWorkspaceEventBus();
        setWorkspaceEventBus(eventBus);
        mocks.createFromTemplate.mockResolvedValue(true);
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.getTemplates.mockReturnValue([]);
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'completed', failedFileNames: [] });
        mocks.listStoredProjects.mockResolvedValue([]);
        mocks.loadRecentProject.mockResolvedValue(true);
        mocks.newProject.mockResolvedValue(true);
        mocks.pickAndImportDawProject.mockResolvedValue(true);
    });

    it('keeps Tab and Shift+Tab inside the dialog while the app behind it has focusable controls', async () => {
        render(
            <>
                <button type="button">Behind the dialog</button>
                <LaunchScreen exiting={false} />
            </>
        );
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const tabbables = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled])'));
        const first = tabbables[0];
        const last = tabbables[tabbables.length - 1];
        expect(first).toBeDefined();

        last?.focus();
        fireEvent.keyDown(last ?? dialog, { key: 'Tab' });
        expect(document.activeElement).toBe(first);

        first?.focus();
        fireEvent.keyDown(first ?? dialog, { key: 'Tab', shiftKey: true });
        expect(document.activeElement).toBe(last);
        expect(screen.getByRole('button', { name: 'Behind the dialog' })).not.toHaveFocus();
    });

    it('leaves a toast rendered outside the launch screen exposed to assistive tech', () => {
        render(
            <>
                <div role="alert">Failed to create a new project.</div>
                <LaunchScreen exiting={false} />
            </>
        );

        expect(screen.getByRole('alert')).toHaveTextContent('Failed to create a new project.');
    });

    describe('leaving the launch screen', () => {
        type LaunchPhase = 'off' | 'on' | 'exiting';

        // One stable tree, so toggling the phase mounts and unmounts only the launch screen.
        const Host = ({ phase }: { phase: LaunchPhase }) => (
            <>
                <main data-focus-landmark="" tabIndex={-1}>
                    Workspace
                </main>
                <input aria-label="Outside input" />
                <button type="button">Held focus at mount</button>
                {phase === 'off' ? null : <LaunchScreen exiting={phase === 'exiting'} />}
            </>
        );

        // Radix restores focus from a timer queued during unmount; a timer queued after it runs after it.
        const afterUnmountRestore = (): Promise<void> =>
            new Promise((resolve) => {
                setTimeout(resolve, 0);
            });

        it('lands focus on the workspace landmark instead of the mount-time element', async () => {
            const { rerender } = render(<Host phase="off" />);
            screen.getByRole('button', { name: 'Held focus at mount' }).focus();
            rerender(<Host phase="on" />);

            rerender(<Host phase="off" />);

            await waitFor(() => {
                expect(screen.getByText('Workspace')).toHaveFocus();
            });
        });

        it('stops trapping while exiting and leaves focus on the outside element the user chose', async () => {
            const { rerender } = render(<Host phase="off" />);
            screen.getByRole('button', { name: 'Held focus at mount' }).focus();
            rerender(<Host phase="on" />);
            rerender(<Host phase="exiting" />);

            screen.getByLabelText('Outside input').focus();
            await waitFor(() => {
                expect(screen.getByLabelText('Outside input')).toHaveFocus();
            });
            rerender(<Host phase="off" />);
            await afterUnmountRestore();

            expect(screen.getByLabelText('Outside input')).toHaveFocus();
            expect(screen.getByText('Workspace')).not.toHaveFocus();
        });
    });

    it('should render the launch dialog with primary actions', () => {
        render(<LaunchScreen exiting={false} />);
        expect(screen.getByRole('dialog', { name: /Sourdaw — start a project/ })).toBeInTheDocument();
        expect(screen.getByText('Sourdaw')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
    });

    it('makes a blank project the primary action and templates and demos secondary', () => {
        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('heading', { name: 'Create a project' })).toBeInTheDocument();
        const newProject = screen.getByRole('button', { name: /New Project/ });
        const templates = screen.getByRole('button', { name: /Templates/ });
        const demos = screen.getByRole('button', { name: /Demos/ });
        expect(newProject).toHaveTextContent('Start with an empty project');
        expect(newProject).toHaveClass('bg-[var(--color-accent-orange)]/10');
        expect(templates).not.toHaveClass('bg-[var(--color-accent-orange)]/10');
        expect(demos).not.toHaveClass('bg-[var(--color-accent-orange)]/10');
    });

    it('counts as an open modal surface until it starts to exit', () => {
        const { rerender } = render(<LaunchScreen exiting={false} />);
        expect(isModalSurfaceOpen()).toBe(true);

        rerender(<LaunchScreen exiting />);

        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('fades out and stops taking pointer input while exiting', () => {
        const { rerender } = render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        expect(dialog).not.toHaveClass('opacity-0');

        rerender(<LaunchScreen exiting />);

        expect(dialog).toHaveClass('opacity-0', 'pointer-events-none', 'motion-reduce:transition-none');
    });

    it('starts a new project in the click handler before shortcuts can run', () => {
        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: /New Project/ }));

        expect(mocks.newProject).toHaveBeenCalledTimes(1);
    });

    it('announces the loading view as a status, in the chosen theme, with the strip that moves the window', () => {
        mocks.newProject.mockReturnValue(new Promise(() => {}));
        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: /New Project/ }));

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('New Project');
        expect(status.closest('[data-surface-theme]')).toBeNull();
        expect(status).toContainElement(screen.getByTestId('title-strip'));
    });

    it('restores the home view when direct new-project activation fails', async () => {
        mocks.newProject.mockResolvedValue(false);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /New Project/ }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to create a new project.', 'error');
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
        });
    });

    it('should dispatch a payloadless export action from the export click', () => {
        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: /Export \.dawproject/ }));

        expect(mocks.executeUserAppAction).toHaveBeenCalledWith({ type: 'exportDawProject' });
    });

    it('opens the template grid and creates the selected template', async () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Templates/ }));

        expect(screen.getByRole('button', { name: /Basic Band/ })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Basic Band/ }));

        await waitFor(() => expect(mocks.createFromTemplate).toHaveBeenCalledWith('basic-band'));
    });

    it('creates the template of a card that is not the first one', async () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'podcast-1', name: 'Podcast One', description: 'A podcast', category: 'podcast' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Templates/ }));
        fireEvent.click(screen.getByRole('radio', { name: /^Podcast$/ }));
        fireEvent.click(screen.getByRole('button', { name: /Podcast One/ }));

        await waitFor(() => expect(mocks.createFromTemplate).toHaveBeenCalledWith('podcast-1'));
        expect(mocks.createFromTemplate).not.toHaveBeenCalledWith('basic-band');
    });

    it('restores the home view when template project activation fails', async () => {
        mocks.createFromTemplate.mockResolvedValue(false);
        mocks.getTemplates.mockReturnValue([
            { id: 'empty', name: 'Empty Project', description: 'A blank canvas', category: 'empty' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Templates/ }));
        fireEvent.click(screen.getByRole('button', { name: /Empty Project/ }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to create a new project.', 'error');
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
        });
    });

    it('filters the demo grid to demo templates', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Demos/ }));

        expect(screen.getByRole('button', { name: /Demo Session/ })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Basic Band/ })).not.toBeInTheDocument();
    });

    describe('with other branches in the project behind the launch screen', () => {
        const routes = [
            {
                route: 'New Project',
                choose: () => fireEvent.click(screen.getByRole('button', { name: /New Project/ })),
                chosenFrom: /New Project/,
                replacement: mocks.newProject,
            },
            {
                route: 'a Recent entry',
                choose: () => fireEvent.click(screen.getByRole('button', { name: 'Open recent project Recent Mix' })),
                chosenFrom: 'Open recent project Recent Mix',
                replacement: mocks.loadRecentProject,
            },
            {
                route: 'a template',
                choose: () => {
                    fireEvent.click(screen.getByRole('button', { name: /Templates/ }));
                    fireEvent.click(screen.getByRole('button', { name: /Basic Band/ }));
                },
                chosenFrom: /Basic Band/,
                replacement: mocks.createFromTemplate,
            },
        ];

        beforeEach(() => {
            branchStore.set(branchListFixture('Idea'));
            mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);
            mocks.getTemplates.mockReturnValue([
                { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            ]);
        });

        it.each(routes)('asks before $route and leaves the view as it was on Cancel', async (entry) => {
            const answer = Promise.withResolvers<boolean>();
            mocks.confirmUser.mockReturnValueOnce(answer.promise);
            render(<LaunchScreen exiting={false} />);

            entry.choose();

            await waitFor(() => expect(mocks.confirmUser).toHaveBeenCalledOnce());
            // No loading view while the question is open: the launch controls are still up.
            expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
            await act(async () => {
                answer.resolve(false);
                await answer.promise;
            });
            // A replacement switches to the loading view in the same turn it starts.
            expect(screen.getByRole('button', { name: entry.chosenFrom })).toBeInTheDocument();
            expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
            expect(entry.replacement).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it.each(routes)('runs $route once the user chose to delete the branches', async (entry) => {
            mocks.confirmUser.mockResolvedValue(true);
            render(<LaunchScreen exiting={false} />);

            entry.choose();

            await waitFor(() => expect(entry.replacement).toHaveBeenCalledOnce());
        });

        it('shows the loading view only once a dropped-file import is approved', async () => {
            let approveReplacement: () => void = () => {
                throw new Error('The drop handed the import no approval callback.');
            };
            mocks.importDroppedLaunchFiles.mockImplementation(
                ({ onReplacementApproved }: { onReplacementApproved?: () => void }) => {
                    if (onReplacementApproved) {
                        approveReplacement = onReplacementApproved;
                    }
                    return new Promise(() => {});
                }
            );
            render(<LaunchScreen exiting={false} />);

            fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
                dataTransfer: { files: [new File(['audio'], 'drums.wav', { type: 'audio/wav' })] },
            });

            await waitFor(() => expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledOnce());
            expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
            act(() => {
                approveReplacement();
            });
            expect(screen.getByText(/Preparing/)).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /New Project/ })).not.toBeInTheDocument();
        });

        it('returns to the home view when a drop that had nothing to ask about is kept open', async () => {
            branchStore.set(branchListFixture());
            const outcome = Promise.withResolvers<{ status: 'kept-open' }>();
            mocks.importDroppedLaunchFiles.mockReturnValue(outcome.promise);
            render(<LaunchScreen exiting={false} />);

            fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
                dataTransfer: { files: [new File(['audio'], 'drums.wav', { type: 'audio/wav' })] },
            });

            await waitFor(() => expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledOnce());
            expect(screen.getByText(/Preparing/)).toBeInTheDocument();
            await act(async () => {
                outcome.resolve({ status: 'kept-open' });
                await outcome.promise;
            });
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });

        it('stays on the home view without an error when a dropped-file import is declined', async () => {
            mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'kept-open' });
            const audioFile = new File(['audio'], 'drums.wav', { type: 'audio/wav' });
            render(<LaunchScreen exiting={false} />);

            fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
                dataTransfer: { files: [audioFile] },
            });

            await waitFor(() => expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledOnce());
            await waitFor(() => expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument());
            expect(mocks.notifyUser).not.toHaveBeenCalled();
        });
    });

    it('loads a selected recent project', async () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: 'Open recent project Recent Mix' }));

        await waitFor(() => expect(mocks.loadRecentProject).toHaveBeenCalledWith('recent-1'));
    });

    it('imports a selected DAWproject', async () => {
        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Import \.dawproject/ }));

        await waitFor(() => expect(mocks.pickAndImportDawProject).toHaveBeenCalledTimes(1));
    });

    // `pickAndImportDawProject` covers both the file picker and the import and only
    // resolves when both are done. Before this, the slowest action on the launch
    // screen reported nothing and stayed clickable for its whole duration.
    it('marks the import button busy and refuses re-entry while an import is running', async () => {
        let settleImport = (_ok: boolean): void => {};
        mocks.pickAndImportDawProject.mockReturnValue(
            new Promise<boolean>((resolve) => {
                settleImport = resolve;
            })
        );
        render(<LaunchScreen exiting={false} />);

        const button = screen.getByRole('button', { name: /Import \.dawproject/ });
        button.focus();
        expect(button).toHaveFocus();

        fireEvent.click(button);

        const busyButton = await screen.findByRole('button', { name: /Importing \.dawproject/ });
        // `disabled` would blur this to <body> the instant the handler ran, so a
        // keyboard user would have to Tab from the top of the launch screen after
        // a picker that can stay up for minutes. `aria-disabled` keeps the element
        // focusable and reachable, and re-entry is blocked by the handler's guard.
        expect(busyButton).toHaveFocus();
        expect(busyButton).not.toBeDisabled();
        expect(busyButton).toHaveAttribute('aria-disabled', 'true');
        expect(busyButton).toHaveAttribute('aria-busy', 'true');

        // A second click while in flight must not start a second import.
        fireEvent.click(busyButton);
        expect(mocks.pickAndImportDawProject).toHaveBeenCalledTimes(1);

        await act(async () => {
            settleImport(false);
        });

        await waitFor(() => {
            expect(screen.getByRole('button', { name: /Import \.dawproject/ })).toHaveAttribute(
                'aria-disabled',
                'false'
            );
        });
    });

    it('dispatches dropped files and renders import failures', async () => {
        const midiFile = new File(['midi'], 'melody.mid', { type: 'audio/midi' });
        const audioFile = new File(['audio'], 'drums.wav', { type: 'audio/wav' });
        mocks.importDroppedLaunchFiles.mockResolvedValue({
            status: 'completed',
            failedFileNames: ['drums.wav'],
        });

        render(<LaunchScreen exiting={false} />);
        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [midiFile, audioFile] },
        });

        await waitFor(() => {
            expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledWith({ files: [midiFile, audioFile] });
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to import "drums.wav"', 'error');
        });
    });

    it('restores the home view and reports an unsupported drop', async () => {
        const unsupportedFile = new File(['notes'], 'notes.txt', { type: 'text/plain' });
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'unsupported' });

        render(<LaunchScreen exiting={false} />);
        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [unsupportedFile] },
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('No supported audio or MIDI files were dropped.', 'warning');
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
        });
    });

    it('restores the home view when dropped-file project activation fails', async () => {
        const audioFile = new File(['audio'], 'drums.wav', { type: 'audio/wav' });
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'activation-failed' });

        render(<LaunchScreen exiting={false} />);
        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [audioFile] },
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to create a new project.', 'error');
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
        });
    });

    it('leaves a superseded drop to the newer project transition', async () => {
        const audioFile = new File(['audio'], 'slow.wav', { type: 'audio/wav' });
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'superseded' });

        render(<LaunchScreen exiting={false} />);
        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [audioFile] },
        });

        await waitFor(() => expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledWith({ files: [audioFile] }));
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    // ── Import / recent failure paths ─────────────────────────────────────────────

    it('does not enter the loading view when the DAWproject import is cancelled', async () => {
        mocks.pickAndImportDawProject.mockResolvedValue(false);
        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Import \.dawproject/ }));

        await waitFor(() => expect(mocks.pickAndImportDawProject).toHaveBeenCalledTimes(1));
        // Stays on home (New Project button still present), no loading name set.
        expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
    });

    it('refreshes the recent-projects list and restores home when a recent project fails to load', async () => {
        const refreshed = [{ key: 'r2', name: 'Newer Mix', updatedAt: Date.now() }];
        mocks.getRecentProjects
            .mockReturnValueOnce([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }])
            .mockReturnValueOnce(refreshed);
        mocks.loadRecentProject.mockResolvedValue('failed');

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: 'Open recent project Recent Mix' }));

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to open "Recent Mix"', 'error');
            expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
        });
    });

    // ── Category filtering ────────────────────────────────────────────────────────

    it('switches the active category in the grid and filters the template list', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'podcast-1', name: 'Podcast One', description: 'A podcast', category: 'podcast' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Templates/ }));

        // Both visible under "All"
        expect(screen.getByRole('button', { name: /Basic Band/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Podcast One/ })).toBeInTheDocument();

        // Switch to Podcast category
        fireEvent.click(screen.getByRole('radio', { name: /^Podcast$/ }));
        expect(screen.queryByRole('button', { name: /Basic Band/ })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Podcast One/ })).toBeInTheDocument();
    });

    it('navigates back from the grid to home', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
        ]);
        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Templates/ }));
        expect(screen.getByRole('button', { name: /Basic Band/ })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Back to home/ }));
        expect(screen.queryByRole('button', { name: /Basic Band/ })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /New Project/ })).toBeInTheDocument();
    });

    // ── Drag-and-drop visual feedback ─────────────────────────────────────────────

    it('keeps the drop highlight when the drag moves to a descendant of the dialog', () => {
        render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropHint = screen.getByText('Drop audio or MIDI to start instantly');

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none' } });
        expect(dropHint.parentElement).toHaveClass('bg-[var(--color-accent-orange)]/10');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget: dropHint }));
        expect(dropHint.parentElement).toHaveClass('bg-[var(--color-accent-orange)]/10');
    });

    it.each([
        { destination: 'an outside node', relatedTarget: document.body },
        { destination: 'no target', relatedTarget: null },
    ])('clears the drop highlight when the drag leaves the dialog for $destination', ({ relatedTarget }) => {
        render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropZone = screen.getByText('Drop audio or MIDI to start instantly').parentElement;

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none' } });
        expect(dropZone).toHaveClass('bg-[var(--color-accent-orange)]/10');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget }));
        expect(dropZone).not.toHaveClass('bg-[var(--color-accent-orange)]/10');
    });

    it('clears the drop highlight when the drag leaves the dialog for a window', () => {
        const { container } = render(
            <>
                <LaunchScreen exiting={false} />
                <iframe title="Outside the launch dialog" />
            </>
        );
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropZone = screen.getByText('Drop audio or MIDI to start instantly').parentElement;
        // Vitest aliases the global window, so use a native DOM Window from the frame.
        const relatedTarget = container.querySelector('iframe')?.contentWindow;
        expect(relatedTarget).toBeTruthy();

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none' } });
        expect(dropZone).toHaveClass('bg-[var(--color-accent-orange)]/10');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget }));
        expect(dropZone).not.toHaveClass('bg-[var(--color-accent-orange)]/10');
    });

    it('formats recent-project timestamps as relative time (just now / Xm ago / Xh ago / Xd ago)', () => {
        const now = Date.now();
        mocks.getRecentProjects.mockReturnValue([
            { key: 'r1', name: 'Just Now', updatedAt: now - 5_000 },
            { key: 'r2', name: 'Minutes Ago', updatedAt: now - 5 * 60_000 },
            { key: 'r3', name: 'Hours Ago', updatedAt: now - 3 * 3_600_000 },
            { key: 'r4', name: 'Days Ago', updatedAt: now - 3 * 86_400_000 },
        ]);

        render(<LaunchScreen exiting={false} />);
        expect(screen.getByText('just now')).toBeInTheDocument();
        expect(screen.getByText('5m ago')).toBeInTheDocument();
        expect(screen.getByText('3h ago')).toBeInTheDocument();
        expect(screen.getByText('3d ago')).toBeInTheDocument();
    });

    it('hides the recent-projects section when there are no recent projects', () => {
        mocks.getRecentProjects.mockReturnValue([]);
        render(<LaunchScreen exiting={false} />);
        expect(screen.queryByRole('list', { name: /Recent projects/ })).not.toBeInTheDocument();
    });

    it('shows All projects… in the Recent Projects header when recent projects exist', () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);
        render(<LaunchScreen exiting={false} />);
        expect(screen.getByRole('list', { name: /Recent projects/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'All projects…' })).toBeInTheDocument();
    });

    it('shows All projects… when Recent is empty but stored projects exist and loads an 11th+ project', async () => {
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.listStoredProjects.mockResolvedValue([
            {
                status: 'readable',
                key: 'sourdaw:project:1100',
                name: 'Eleventh Song',
                createdAt: 1100,
                updatedAt: Date.now() - 10_000,
            },
            { status: 'unreadable', key: 'sourdaw:project:999', label: '999' },
        ]);
        mocks.loadRecentProject.mockResolvedValue('committed');

        render(<LaunchScreen exiting={false} />);

        const allProjectsButton = await screen.findByRole('button', { name: 'All projects…' });
        fireEvent.click(allProjectsButton);

        expect(await screen.findByRole('heading', { name: 'All projects' })).toBeInTheDocument();
        expect(await screen.findByText('Unreadable')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /Eleventh Song/ }));

        await waitFor(() => expect(mocks.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:1100'));
    });

    it('switches to All projects view when dialog.openAllProjects fires', async () => {
        mocks.listStoredProjects.mockResolvedValue([
            {
                status: 'readable',
                key: 'sourdaw:project:500',
                name: 'Desktop Menu Song',
                createdAt: 500,
                updatedAt: Date.now() - 5_000,
            },
        ]);

        render(<LaunchScreen exiting={false} />);

        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });

        expect(await screen.findByRole('heading', { name: 'All projects' })).toBeInTheDocument();
        expect(await screen.findByRole('button', { name: /Desktop Menu Song/ })).toBeInTheDocument();
    });

    it('shows All projects… when Recent is empty and storage fails so the user can retry', async () => {
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.listStoredProjects
            .mockRejectedValueOnce(new Error('IDB unavailable'))
            .mockRejectedValueOnce(new Error('IDB unavailable'))
            .mockResolvedValueOnce([
                {
                    status: 'readable',
                    key: 'sourdaw:project:700',
                    name: 'Recovered Launch Song',
                    createdAt: 700,
                    updatedAt: Date.now() - 5_000,
                },
            ]);

        render(<LaunchScreen exiting={false} />);

        const allProjectsButton = screen.getByRole('button', { name: 'All projects…' });
        fireEvent.click(allProjectsButton);

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stored projects.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByRole('button', { name: /Recovered Launch Song/ })).toBeInTheDocument();
    });

    it('does not notify failure or reset to home when a stored project load is aborted', async () => {
        const load = Promise.withResolvers<'aborted'>();
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.listStoredProjects.mockResolvedValue([
            {
                status: 'readable',
                key: 'sourdaw:project:800',
                name: 'Superseded Song',
                createdAt: 800,
                updatedAt: Date.now() - 5_000,
            },
        ]);
        mocks.loadRecentProject.mockReturnValue(load.promise);

        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: 'All projects…' }));
        fireEvent.click(await screen.findByRole('button', { name: /Superseded Song/ }));

        await waitFor(() => expect(mocks.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:800'));
        await act(async () => {
            load.resolve('aborted');
            await load.promise;
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /New Project/ })).not.toBeInTheDocument();
    });
});
