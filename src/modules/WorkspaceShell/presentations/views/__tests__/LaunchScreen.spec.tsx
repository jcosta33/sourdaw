import { type ReactElement } from 'react';

import { act, fireEvent, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { Container } from '#/infra/di/Container';
import { branchStore } from '#/modules/CrdtDocument/stores';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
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
    | { readonly status: 'newer-version'; readonly key: string; readonly label: string }
    | { readonly status: 'unreadable'; readonly key: string; readonly label: string };
const mocks = vi.hoisted(() => ({
    createFromTemplate: vi.fn(),
    getRecentProjects: vi.fn((): RecentProjectFixture[] => []),
    getPreviewLoop: vi.fn(() => undefined),
    getTemplates: vi.fn((): TemplateFixture[] => []),
    importDroppedLaunchFiles: vi.fn(),
    confirmUser: vi.fn<() => Promise<boolean>>(),
    listStoredProjects: vi.fn(async (): Promise<readonly StoredProjectFixture[]> => []),
    loadRecentProject: vi.fn(),
    newProject: vi.fn(),
    notifyUser: vi.fn(),
    offerBackupRecoveryForFailedOpen: vi.fn(),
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
    offerBackupRecoveryForFailedOpen: mocks.offerBackupRecoveryForFailedOpen,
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

const scrollIntoView = vi.fn<HTMLElement['scrollIntoView']>();

const layerOf = (element: Element | null): number =>
    Number(/(?:^| )z-\[?(\d+)\]?(?: |$)/.exec(element?.className ?? '')?.[1]);

// The shared setup stubs the tooltip out; the tip beside the Import key is observed through the real one.
vi.unmock('#/components/ui/tooltip');

// The app stands its tooltips under one provider, which that tip needs.
const render = (screenUnderTest: ReactElement) => renderBare(screenUnderTest, { wrapper: TooltipProvider });

describe('LaunchScreen', () => {
    let eventBus: ReturnType<typeof createFakeWorkspaceEventBus>;

    beforeEach(() => {
        Container.clear();
        vi.clearAllMocks();
        branchStore.set(branchListFixture());
        // The launch screen stands while no project is open.
        projectStore.set(structuredClone(defaultProjectStoreState));
        eventBus = createFakeWorkspaceEventBus();
        setWorkspaceEventBus(eventBus);
        mocks.createFromTemplate.mockResolvedValue(true);
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.getTemplates.mockReturnValue([]);
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'completed', failedFileNames: [] });
        mocks.listStoredProjects.mockResolvedValue([]);
        mocks.loadRecentProject.mockResolvedValue(true);
        mocks.newProject.mockResolvedValue(true);
        mocks.offerBackupRecoveryForFailedOpen.mockResolvedValue('unavailable');
        mocks.pickAndImportDawProject.mockResolvedValue(true);
        // jsdom has no scrollIntoView of its own.
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    });

    afterEach(() => {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    });

    it('keeps Tab and Shift+Tab inside the dialog while the app behind it has focusable controls', async () => {
        render(
            <>
                <button type="button">Behind the dialog</button>
                <LaunchScreen exiting={false} />
            </>
        );
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const tabbables = Array.from(
            dialog.querySelectorAll<HTMLElement>('button:not([disabled]):not([tabindex="-1"])')
        );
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

    it('makes a blank project the one primary key, beside the templates and demos', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
        ]);

        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('region', { name: 'Create a project' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 2, name: 'Create a project' })).toHaveClass('sr-only');
        const newProject = screen.getByRole('button', { name: 'New Project' });
        expect(newProject).not.toHaveAccessibleDescription();
        expect(newProject).toHaveAttribute('data-variant', 'primary');
        expect(newProject).toHaveAttribute('data-size', 'xl');
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        expect(dialog.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
        expect(screen.getByRole('button', { name: 'Basic Band' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Demo Session' })).toBeInTheDocument();
    });

    it('leaves the empty template out of the gallery, where New Project does its work', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'empty', name: 'Empty Project', description: 'A blank canvas', category: 'empty' },
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
        ]);

        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('button', { name: 'Basic Band' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Empty Project' })).not.toBeInTheDocument();
    });

    it('writes no line that only decorates the screen', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
        ]);

        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('heading', { level: 1, name: 'Sourdaw' }).nextElementSibling).toBeNull();
        for (const line of [
            'Start with an empty project',
            'Start empty, use a template, or explore a demo.',
            'Pre-baked recipes',
            "Hear what's cooking",
            'Sourdaw Studio · Time to cook',
        ]) {
            expect(screen.queryByText(line)).not.toBeInTheDocument();
        }
        expect(screen.getByRole('heading', { level: 3, name: 'Templates' })).toHaveClass('sr-only');
        expect(screen.getByText('Drop audio or MIDI to start instantly')).toBeInTheDocument();
        expect(screen.getByText('Import from Ableton, Bitwig, Studio One…')).not.toBeVisible();
    });

    it('keeps the .dawproject sources in a tip beside the Import key and in its description', async () => {
        const sources = 'Import from Ableton, Bitwig, Studio One…';
        render(<LaunchScreen exiting={false} />);

        const importKey = screen.getByRole('button', { name: 'Import .dawproject' });
        expect(importKey).toHaveAccessibleDescription(sources);
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        act(() => {
            screen.getByRole('button', { name: 'About importing .dawproject' }).focus();
        });

        expect(await screen.findByRole('tooltip')).toHaveTextContent(sources);
        expect(importKey).toHaveAccessibleDescription(sources);
        // The start screen is opaque and fills the window, so a tip on a lower layer is never seen.
        const startScreen = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const tip = document.querySelector('[data-slot="tooltip-content"]');
        expect(layerOf(tip)).toBeGreaterThan(layerOf(startScreen));
    });

    it('sizes the pictures from the rows of the whole shelf, so that choosing a category resizes no card', () => {
        const templates = (category: string, count: number): TemplateFixture[] =>
            Array.from({ length: count }, (_, index) => ({
                id: `${category}-${String(index)}`,
                name: `${category} ${String(index)}`,
                description: 'A template',
                category,
            }));
        mocks.getTemplates.mockReturnValue([
            ...templates('empty', 1),
            ...templates('music', 7),
            ...templates('film', 3),
            ...templates('demo', 4),
        ]);

        render(<LaunchScreen exiting={false} />);

        const board = screen.getByTestId('launch-board');
        const rows = () =>
            ['--template-rows-of-four', '--template-rows-of-five', '--demo-rows'].map((name) =>
                board.style.getPropertyValue(name)
            );
        expect(rows()).toEqual(['3', '2', '1']);
        expect(board).toHaveClass(
            'min-[960px]:[container-type:size]',
            'min-[960px]:[--template-rows:var(--template-rows-of-four)]',
            'min-[1180px]:[--template-rows:var(--template-rows-of-five)]',
            'min-[960px]:[--picture-growth:max(0px,(100cqh_-_106px_-_var(--template-rows)_*_227px_-_var(--demo-rows)_*_251px)_/_(var(--template-rows)_+_var(--demo-rows)))]'
        );

        fireEvent.click(screen.getByRole('tab', { name: 'Film' }));

        expect(rows()).toEqual(['3', '2', '1']);
    });

    it('starts with the focus on New Project', () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);

        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('button', { name: 'New Project' })).toHaveFocus();
    });

    it('tabs from New Project to the recent projects, the DAWproject keys, the tabs and the cards', () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);
        mocks.getTemplates.mockReturnValue([
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
        ]);

        render(<LaunchScreen exiting={false} />);

        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const tabbables = Array.from(
            dialog.querySelectorAll<HTMLElement>('button:not([disabled]):not([tabindex="-1"])')
        );
        expect(tabbables.map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual([
            'New Project',
            'All projects…',
            'Open recent project Recent Mix',
            'Import .dawproject',
            'About importing .dawproject',
            'All',
            'Basic Band',
            'Demo Session',
        ]);
    });

    it('moves between the category tabs with the arrow keys', () => {
        render(<LaunchScreen exiting={false} />);
        const all = screen.getByRole('tab', { name: 'All' });
        all.focus();

        fireEvent.keyDown(all, { key: 'ArrowRight' });

        expect(screen.getByRole('tab', { name: 'Demos' })).toHaveFocus();
    });

    it('follows the chosen theme rather than holding a dark one', () => {
        render(<LaunchScreen exiting={false} />);

        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        expect(dialog).not.toHaveAttribute('data-surface-theme');
        expect(dialog.querySelector('[data-surface-theme]')).toBeNull();
    });

    it('draws the strip that moves the window above the plates, and after them in the tab order', () => {
        render(<LaunchScreen exiting={false} />);

        const strip = screen.getByTestId('title-strip');
        const plate = screen.getByTestId('launch-start-plate');
        expect(plate.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(strip.parentElement).toHaveClass('order-first');
    });

    it('draws the still mark, which inks its particles on a light ground', () => {
        render(<LaunchScreen exiting={false} />);

        const mark = screen.getByRole('img', { name: 'Sourdaw logo' });
        expect(mark.querySelector('style')).toBeNull();
        expect(mark.querySelectorAll('span[aria-hidden]').length).toBeGreaterThan(0);
    });

    const levelWithPictures =
        '[@media(min-width:960px)_and_(min-height:780px)]:mt-[calc(35px+var(--picture-growth,clamp(0px,(100dvh-900px)/3,72px)))]';

    it('starts the drop field level with the second row of pictures on a first visit', async () => {
        render(<LaunchScreen exiting={false} />);
        await act(async () => {});

        expect(screen.getByTestId('launch-drop-field')).toHaveClass(levelWithPictures);
    });

    it('keeps All projects… up until the stored projects are known to be none', async () => {
        const listed = Promise.withResolvers<readonly StoredProjectFixture[]>();
        mocks.listStoredProjects.mockReturnValue(listed.promise);
        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('button', { name: 'All projects…' })).toBeInTheDocument();
        expect(screen.getByTestId('launch-drop-field')).not.toHaveClass(levelWithPictures);

        await act(async () => {
            listed.resolve([]);
        });

        expect(screen.queryByRole('button', { name: 'All projects…' })).not.toBeInTheDocument();
        expect(screen.getByTestId('launch-drop-field')).toHaveClass(levelWithPictures);
    });

    it('keeps the drop field a plain step below the recent projects once there are some', () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);

        render(<LaunchScreen exiting={false} />);

        const field = screen.getByTestId('launch-drop-field');
        expect(field).toHaveClass('mt-5');
        expect(field).not.toHaveClass(levelWithPictures);
    });

    // The secondary tone is the one measured at 4.5:1 on the field in both themes.
    it('writes the drop hint in the secondary text tone', () => {
        render(<LaunchScreen exiting={false} />);

        const hint = screen.getByText('Drop audio or MIDI to start instantly');
        expect(screen.getByTestId('launch-drop-field')).toHaveClass('text-text-secondary');
        expect(hint).toHaveAttribute('class', 'px-2 text-center');
    });

    it('counts as an open modal surface until it starts to exit', () => {
        const { rerender } = render(<LaunchScreen exiting={false} />);
        expect(isModalSurfaceOpen()).toBe(true);

        rerender(<LaunchScreen exiting />);

        expect(isModalSurfaceOpen()).toBe(false);
    });

    it('fades out, without growing, and stops taking pointer input while exiting', () => {
        const { rerender } = render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        expect(dialog).not.toHaveClass('opacity-0');

        rerender(<LaunchScreen exiting />);

        expect(dialog).toHaveClass(
            'opacity-0',
            'pointer-events-none',
            'transition-opacity',
            'duration-200',
            'motion-reduce:transition-none'
        );
        expect(dialog.className).not.toContain('scale');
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

    it('offers the DAWproject import and no export, for which the start screen has no project', () => {
        render(<LaunchScreen exiting={false} />);

        expect(screen.getByRole('button', { name: 'Import .dawproject' })).toHaveClass('w-full');
        expect(screen.queryByRole('button', { name: /Export/ })).not.toBeInTheDocument();
    });

    it('creates the project of a template card chosen on the launch screen', async () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'demo', name: 'Demo Session', description: 'A demo', category: 'demo' },
        ]);

        render(<LaunchScreen exiting={false} />);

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
        fireEvent.click(screen.getByRole('tab', { name: 'Podcast' }));
        fireEvent.click(screen.getByRole('button', { name: /Podcast One/ }));

        await waitFor(() => expect(mocks.createFromTemplate).toHaveBeenCalledWith('podcast-1'));
        expect(mocks.createFromTemplate).not.toHaveBeenCalledWith('basic-band');
    });

    it('restores the home view when template project activation fails', async () => {
        mocks.createFromTemplate.mockResolvedValue(false);
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
        ]);

        render(<LaunchScreen exiting={false} />);
        fireEvent.click(screen.getByRole('button', { name: /Basic Band/ }));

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
        fireEvent.click(screen.getByRole('tab', { name: 'Demos' }));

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
                choose: () => fireEvent.click(screen.getByRole('button', { name: /Basic Band/ })),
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
        // focusable and reachable, and the unavailable key takes no click.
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
            expect(screen.getByRole('button', { name: /Import \.dawproject/ })).not.toHaveAttribute('aria-disabled');
        });
        expect(screen.getByRole('button', { name: /Import \.dawproject/ })).toHaveAttribute('aria-busy', 'false');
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
            expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledWith({
                files: [midiFile, audioFile],
                onReplacementApproved: expect.any(Function),
            });
            expect(mocks.notifyUser).toHaveBeenCalledWith('Failed to import "drums.wav"', 'error');
        });
    });

    it('reports an unsupported drop without showing the wait, and keeps the focus where it was', async () => {
        const unsupportedFile = new File(['notes'], 'notes.txt', { type: 'text/plain' });
        const verdict = Promise.withResolvers<{ status: 'unsupported' }>();
        mocks.importDroppedLaunchFiles.mockReturnValue(verdict.promise);
        render(<LaunchScreen exiting={false} />);
        const newProject = screen.getByRole('button', { name: 'New Project' });

        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [unsupportedFile] },
        });

        await waitFor(() => expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledOnce());
        expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
        await act(async () => {
            verdict.resolve({ status: 'unsupported' });
            await verdict.promise;
        });
        expect(mocks.notifyUser).toHaveBeenCalledWith('No supported audio or MIDI files were dropped.', 'warning');
        expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
        expect(newProject).toHaveFocus();
    });

    it('restores the home view when dropped-file project activation fails', async () => {
        const audioFile = new File(['audio'], 'drums.wav', { type: 'audio/wav' });
        mocks.importDroppedLaunchFiles.mockImplementation(
            async ({ onReplacementApproved }: { onReplacementApproved: () => Promise<void> }) => {
                await onReplacementApproved();
                return { status: 'activation-failed' };
            }
        );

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

        await waitFor(() =>
            expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledWith({
                files: [audioFile],
                onReplacementApproved: expect.any(Function),
            })
        );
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

    it('returns the focus to the recent row after it fails to open', async () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);
        mocks.loadRecentProject.mockResolvedValue('not-found');
        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: 'Open recent project Recent Mix' }));

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'Open recent project Recent Mix' })).toHaveFocus();
        });
    });

    it('gives the focus to New Project when the row that failed to open has gone', async () => {
        mocks.getRecentProjects
            .mockReturnValueOnce([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }])
            .mockReturnValue([]);
        mocks.loadRecentProject.mockRejectedValue(new Error('The project is gone.'));
        render(<LaunchScreen exiting={false} />);

        fireEvent.click(screen.getByRole('button', { name: 'Open recent project Recent Mix' }));

        await waitFor(() => expect(screen.getByRole('button', { name: 'New Project' })).toHaveFocus());
        expect(screen.queryByRole('button', { name: 'Open recent project Recent Mix' })).not.toBeInTheDocument();
    });

    // ── Category filtering ────────────────────────────────────────────────────────

    it('switches the active category in the grid and filters the template list', () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
            { id: 'podcast-1', name: 'Podcast One', description: 'A podcast', category: 'podcast' },
        ]);

        render(<LaunchScreen exiting={false} />);

        // Both visible under "All"
        expect(screen.getByRole('button', { name: /Basic Band/ })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Podcast One/ })).toBeInTheDocument();

        // Switch to Podcast category
        fireEvent.click(screen.getByRole('tab', { name: 'Podcast' }));
        expect(screen.queryByRole('button', { name: /Basic Band/ })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Podcast One/ })).toBeInTheDocument();
    });

    it('puts All projects in the gallery place, and Back to home brings the gallery back', async () => {
        mocks.getTemplates.mockReturnValue([
            { id: 'basic-band', name: 'Basic Band', description: 'A band', category: 'music' },
        ]);
        render(<LaunchScreen exiting={false} />);

        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });
        expect(await screen.findByRole('heading', { name: 'All projects' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Basic Band/ })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'New Project' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Back to home' }));

        expect(screen.getByRole('button', { name: /Basic Band/ })).toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'All projects' })).not.toBeInTheDocument();
    });

    it('brings All projects into view when it opens, and again once listed, with the focus in it', async () => {
        const listed = Promise.withResolvers<StoredProjectFixture[]>();
        mocks.listStoredProjects.mockReturnValue(listed.promise);
        render(<LaunchScreen exiting={false} />);

        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });
        const section = await screen.findByRole('region', { name: 'All projects' });

        expect(screen.getByRole('button', { name: 'Back to home' })).toHaveFocus();
        expect(scrollIntoView.mock.contexts.at(-1)).toBe(section);
        expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'start' });
        const callsBeforeTheList = scrollIntoView.mock.calls.length;

        await act(async () => {
            listed.resolve([]);
            await listed.promise;
        });

        await waitFor(() => expect(scrollIntoView.mock.calls.length).toBeGreaterThan(callsBeforeTheList));
        expect(scrollIntoView.mock.contexts.at(-1)).toBe(section);
    });

    it('returns the focus to All projects… after Back to home', async () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);
        render(<LaunchScreen exiting={false} />);
        const opener = screen.getByRole('button', { name: 'All projects…' });
        fireEvent.click(opener);
        const back = await screen.findByRole('button', { name: 'Back to home' });

        back.focus();
        fireEvent.click(back);

        expect(opener).toHaveFocus();
    });

    it('returns the focus to New Project when only the menu opened All projects', async () => {
        render(<LaunchScreen exiting={false} />);
        // The list is in, and empty, before the view is left: only then is there no key that opens it.
        await act(async () => {
            eventBus.fire('dialog.openAllProjects');
        });
        const back = await screen.findByRole('button', { name: 'Back to home' });

        back.focus();
        fireEvent.click(back);

        expect(screen.getByRole('button', { name: 'New Project' })).toHaveFocus();
    });

    it('takes a drop while All projects is open', async () => {
        const audioFile = new File(['audio'], 'drums.wav', { type: 'audio/wav' });
        render(<LaunchScreen exiting={false} />);
        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });
        expect(await screen.findByRole('heading', { name: 'All projects' })).toBeInTheDocument();

        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [audioFile] },
        });

        await waitFor(() =>
            expect(mocks.importDroppedLaunchFiles).toHaveBeenCalledWith({
                files: [audioFile],
                onReplacementApproved: expect.any(Function),
            })
        );
    });

    it('stays on All projects, with the focus where it was, after a drop it cannot import', async () => {
        mocks.importDroppedLaunchFiles.mockResolvedValue({ status: 'unsupported' });
        render(<LaunchScreen exiting={false} />);
        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });
        const back = await screen.findByRole('button', { name: 'Back to home' });
        back.focus();

        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [new File(['notes'], 'notes.txt', { type: 'text/plain' })] },
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith('No supported audio or MIDI files were dropped.', 'warning');
        });
        expect(screen.getByRole('heading', { name: 'All projects' })).toBeInTheDocument();
        expect(back).toHaveFocus();
    });

    it('stays on All projects, with the focus where it was, when the question a drop raises is declined', async () => {
        const verdict = Promise.withResolvers<{ status: 'kept-open' }>();
        mocks.importDroppedLaunchFiles.mockReturnValue(verdict.promise);
        render(<LaunchScreen exiting={false} />);
        act(() => {
            eventBus.fire('dialog.openAllProjects');
        });
        const back = await screen.findByRole('button', { name: 'Back to home' });

        fireEvent.drop(screen.getByRole('dialog', { name: /Sourdaw — start a project/ }), {
            dataTransfer: { files: [new File(['audio'], 'drums.wav', { type: 'audio/wav' })] },
        });
        await act(async () => {
            verdict.resolve({ status: 'kept-open' });
            await verdict.promise;
        });

        expect(screen.getByRole('heading', { name: 'All projects' })).toBeInTheDocument();
        expect(back).toHaveFocus();
    });

    // ── Drag-and-drop visual feedback ─────────────────────────────────────────────

    it('keeps the drop highlight when the drag moves to a descendant of the dialog', () => {
        render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropHint = screen.getByText('Drop audio or MIDI to start instantly');
        const dropField = screen.getByTestId('launch-drop-field');

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none', types: ['Files'] } });
        expect(dropField).toHaveAttribute('data-holding', 'true');
        expect(dropField).toHaveClass('outline-border-focus');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget: dropHint }));
        expect(dropField).toHaveAttribute('data-holding', 'true');
    });

    it.each([
        { destination: 'an outside node', relatedTarget: document.body },
        { destination: 'no target', relatedTarget: null },
    ])('clears the drop highlight when the drag leaves the dialog for $destination', ({ relatedTarget }) => {
        render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropField = screen.getByTestId('launch-drop-field');

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none', types: ['Files'] } });
        expect(dropField).toHaveAttribute('data-holding', 'true');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget }));
        expect(dropField).toHaveAttribute('data-holding', 'false');
    });

    it('neither lights the field nor shows an import for a drag that carries no files', () => {
        render(<LaunchScreen exiting={false} />);
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dataTransfer = { dropEffect: 'copy', types: ['text/plain', 'text/uri-list'] };

        const leftToTheBrowser = fireEvent.dragOver(dialog, { dataTransfer });

        // Cancelled, and refused: the browser neither drops it here nor opens the link.
        expect(leftToTheBrowser).toBe(false);
        expect(dataTransfer.dropEffect).toBe('none');
        expect(screen.getByTestId('launch-drop-field')).toHaveAttribute('data-holding', 'false');
        expect(screen.queryByText(/Preparing/)).not.toBeInTheDocument();
        expect(mocks.importDroppedLaunchFiles).not.toHaveBeenCalled();
    });

    it('clears the drop highlight when the drag leaves the dialog for a window', () => {
        const { container } = render(
            <>
                <LaunchScreen exiting={false} />
                <iframe title="Outside the launch dialog" />
            </>
        );
        const dialog = screen.getByRole('dialog', { name: /Sourdaw — start a project/ });
        const dropField = screen.getByTestId('launch-drop-field');
        // Vitest aliases the global window, so use a native DOM Window from the frame.
        const relatedTarget = container.querySelector('iframe')?.contentWindow;
        expect(relatedTarget).toBeTruthy();

        fireEvent.dragOver(dialog, { dataTransfer: { dropEffect: 'none', types: ['Files'] } });
        expect(dropField).toHaveAttribute('data-holding', 'true');

        fireEvent(dialog, new MouseEvent('dragleave', { bubbles: true, relatedTarget }));
        expect(dropField).toHaveAttribute('data-holding', 'false');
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
        expect(screen.queryByRole('heading', { name: 'Recent Projects' })).not.toBeInTheDocument();
    });

    it('shows nothing about earlier projects on a first visit', async () => {
        render(<LaunchScreen exiting={false} />);

        await waitFor(() => expect(mocks.listStoredProjects).toHaveBeenCalled());
        await act(async () => {});

        expect(screen.queryByRole('button', { name: 'All projects…' })).not.toBeInTheDocument();
        expect(screen.queryByRole('heading', { name: 'Recent Projects' })).not.toBeInTheDocument();
    });

    it('lists up to ten recent projects by name and time, the name giving way before the time', () => {
        mocks.getRecentProjects.mockReturnValue(
            Array.from({ length: 12 }, (_, index) => ({
                key: `recent-${String(index + 1)}`,
                name: `Take ${String(index + 1)}`,
                updatedAt: Date.now(),
            }))
        );

        render(<LaunchScreen exiting={false} />);

        const list = screen.getByRole('list', { name: 'Recent projects' });
        const rows = within(list).getAllByRole('button');
        expect(rows).toHaveLength(10);
        expect(rows.map((row) => row.textContent)).toContain('Take 1just now');
        expect(within(list).getByText('Take 1')).toHaveClass('truncate', 'min-w-0');
        expect(within(list).getAllByText('just now')[0]).toHaveClass('shrink-0');
    });

    it('writes a recent project name in the resting tone, and in full when pointed at or focused', () => {
        mocks.getRecentProjects.mockReturnValue([{ key: 'recent-1', name: 'Recent Mix', updatedAt: Date.now() }]);

        render(<LaunchScreen exiting={false} />);

        const row = screen.getByRole('button', { name: 'Open recent project Recent Mix' });
        const name = within(row).getByText('Recent Mix');
        expect(row).toHaveClass('group');
        expect(name).toHaveClass(
            'text-text-name',
            'group-hover:text-foreground',
            'group-focus-visible:text-foreground'
        );
        expect(name).not.toHaveClass('text-foreground');
        expect(name).not.toHaveClass('text-text-primary');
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
        // With the list in, the key is there for what the list holds and not only because it is loading.
        await act(async () => {});

        const allProjectsButton = screen.getByRole('button', { name: 'All projects…' });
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
        // With the first load failed, the key is there for the failure and not only because it is loading.
        await act(async () => {});

        const allProjectsButton = screen.getByRole('button', { name: 'All projects…' });
        fireEvent.click(allProjectsButton);

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stored projects.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        // The list being asked for again is not yet known to be empty, so the way to it stays.
        expect(screen.getByRole('button', { name: 'All projects…' })).toBeInTheDocument();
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

        fireEvent.click(await screen.findByRole('button', { name: 'All projects…' }));
        fireEvent.click(await screen.findByRole('button', { name: /Superseded Song/ }));

        await waitFor(() => expect(mocks.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:800'));
        await act(async () => {
            load.resolve('aborted');
            await load.promise;
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /New Project/ })).not.toBeInTheDocument();
    });

    it('offers backup recovery in recovery mode when opening a stored project fails', async () => {
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.listStoredProjects.mockResolvedValue([
            {
                status: 'readable',
                key: 'sourdaw:project:801',
                name: 'Damaged Launch Song',
                createdAt: 801,
                updatedAt: Date.now() - 5_000,
                projectId: '33333333-3333-4333-8333-333333333333',
            },
        ]);
        mocks.loadRecentProject.mockResolvedValue('failed');
        mocks.offerBackupRecoveryForFailedOpen.mockResolvedValue('recovered');

        render(<LaunchScreen exiting={false} />);

        fireEvent.click(await screen.findByRole('button', { name: 'All projects…' }));
        fireEvent.click(await screen.findByRole('button', { name: /Damaged Launch Song/ }));

        await waitFor(() =>
            expect(mocks.offerBackupRecoveryForFailedOpen).toHaveBeenCalledWith({
                projectId: '33333333-3333-4333-8333-333333333333',
                projectName: 'Damaged Launch Song',
                mode: 'recovery',
                shouldContinue: expect.any(Function),
            })
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith('Opened a backup copy of "Damaged Launch Song".', 'info');
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Failed to open "Damaged Launch Song"', 'error');
    });

    it('renders newer-version stored projects with "Requires newer Sourdaw" and returns home without backup recovery on newer-version', async () => {
        mocks.getRecentProjects.mockReturnValue([]);
        mocks.listStoredProjects.mockResolvedValue([
            {
                status: 'readable',
                key: 'sourdaw:project:802',
                name: 'Recent Entry In Newer Format',
                createdAt: 802,
                updatedAt: Date.now() - 5_000,
                projectId: '55555555-5555-4555-8555-555555555555',
            },
            { status: 'newer-version', key: 'sourdaw:project:803', label: 'Future Launch Song' },
        ]);
        mocks.loadRecentProject.mockResolvedValue('newer-version');

        render(<LaunchScreen exiting={false} />);

        fireEvent.click(await screen.findByRole('button', { name: 'All projects…' }));
        expect(await screen.findByText('Requires newer Sourdaw')).toBeInTheDocument();
        expect(screen.getByText('Future Launch Song')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Recent Entry In Newer Format/ }));

        await waitFor(() => expect(mocks.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:802'));
        expect(await screen.findByRole('button', { name: /New Project/ })).toBeInTheDocument();
        expect(mocks.offerBackupRecoveryForFailedOpen).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Failed to open "Recent Entry In Newer Format"', 'error');
    });
});
