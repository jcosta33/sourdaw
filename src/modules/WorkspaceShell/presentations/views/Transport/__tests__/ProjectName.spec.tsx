import { type ComponentProps } from 'react';

import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { shortcutStore } from '#/modules/CommandInterface/stores';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { ProjectName } from '../ProjectName';

const renameProject = vi.hoisted(() => vi.fn());
const saveProject = vi.hoisted(() => vi.fn());

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    renameProject,
    saveProject,
}));

// The menu's offset does not reach the DOM, so the drawn menu carries it.
vi.mock('#/components/ui/dropdown-menu', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/components/ui/dropdown-menu')>();
    const DropdownMenuContent = (props: ComponentProps<typeof actual.DropdownMenuContent>) => (
        <actual.DropdownMenuContent data-asked-offset={props.sideOffset} {...props} />
    );

    return { ...actual, DropdownMenuContent };
});

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

const openProjectMenu = (): void => {
    // Radix opens a dropdown on pointer down, as a real press does.
    fireEvent.pointerDown(screen.getByTestId('project-name'), { pointerId: 1, button: 0 });
};

/** Chooses Rename… from the Project menu and waits for the menu to hand focus to the field. */
const openRenameField = async (): Promise<HTMLInputElement> => {
    openProjectMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    return screen.findByRole<HTMLInputElement>('textbox', { name: 'Project name' });
};

describe('ProjectName', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders the project name readout', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        expect(screen.getByText('My Song')).toBeInTheDocument();
        expect(screen.getByTestId('project-name')).toHaveClass('h-[30px]');
    });

    it('opens its menu 4px under the project bar, which the 30px key stops 4px short of', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        openProjectMenu();

        expect(screen.getByRole('menu', { name: 'Project menu' })).toHaveAttribute('data-asked-offset', '8');
    });

    it('keeps the whole of a long name on the truncated text', () => {
        const name = 'A maximum length project name that the bar cannot show in full';
        renderWithTooltip(<ProjectName name={name} dirty={false} />);

        // jsdom lays nothing out: this pins the ellipsis class and the title, not the drawn result.
        expect(screen.getByText(name)).toHaveClass('truncate', 'min-w-8');
        expect(screen.getByText(name)).toHaveAttribute('title', name);
    });

    it('puts no clipping wrapper around the rename field, so its focus ring shows', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        const input = await openRenameField();
        const wrapper = input.closest('.transport-bar__project-name');

        const overflowDeclarations = stylesheetRules().flatMap(({ selector, declarations }) =>
            declarations.filter(({ property }) => property === 'overflow').map(({ value }) => ({ selector, value }))
        );
        const onTheWrapper = overflowDeclarations.filter(({ selector }) => wrapper?.matches(selector));

        expect(wrapper).not.toBeNull();
        expect(onTheWrapper).toEqual([]);
    });

    it('shows the dirty indicator only when dirty is true, and Saved otherwise', () => {
        const { rerender } = renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        expect(screen.queryByTitle('Unsaved changes')).not.toBeInTheDocument();
        expect(screen.getByText('Saved')).toBeInTheDocument();

        rerender(
            <TooltipProvider>
                <ProjectName name="My Song" dirty={true} />
            </TooltipProvider>
        );

        expect(screen.getByTitle('Unsaved changes')).toHaveTextContent('Unsaved');
        expect(screen.queryByText('Saved')).not.toBeInTheDocument();
        expect(screen.getByTestId('project-name')).toHaveAccessibleDescription('Unsaved');
    });

    it('shows Not saving instead of Saved or Unsaved when background saving is failing', () => {
        const { rerender } = renderWithTooltip(<ProjectName name="My Song" dirty={false} autoSaveFailing={true} />);

        const indicator = screen.getByTestId('autosave-failing-indicator');
        expect(indicator).toHaveTextContent('Not saving');
        expect(indicator).toHaveAttribute('title', 'Background saving is failing');
        expect(screen.queryByText('Saved')).not.toBeInTheDocument();
        expect(screen.getByTestId('project-name')).toHaveAccessibleDescription('Not saving');

        rerender(
            <TooltipProvider>
                <ProjectName name="My Song" dirty={true} autoSaveFailing={true} />
            </TooltipProvider>
        );

        expect(screen.getByTestId('autosave-failing-indicator')).toHaveTextContent('Not saving');
        expect(screen.queryByText('Unsaved')).not.toBeInTheDocument();
        expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    });

    it('writes the Project menu shortcuts from the registry, the own binding first', () => {
        const previous = shortcutStore.value;
        shortcutStore.set({
            definitions: [
                {
                    id: 'project.saveProject',
                    label: 'Save Project',
                    category: 'workflow',
                    defaultKeys: ['mod+s'],
                    action: { type: 'appAction', action: { type: 'saveProject' } },
                },
                {
                    id: 'project.openExportDialog',
                    label: 'Export Audio…',
                    category: 'workflow',
                    defaultKeys: ['mod+shift+e'],
                    action: { type: 'callback', id: 'openExportDialog' },
                },
            ],
            customMappings: { 'project.saveProject': ['mod+alt+k'] },
        });
        try {
            renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
            openProjectMenu();

            expect(screen.getByRole('menuitem', { name: /^Save/ })).toHaveTextContent('Save⌘ ⌥ K');
            expect(screen.getByRole('menuitem', { name: /^Export Audio/ })).toHaveTextContent('Export Audio…⌘ ⇧ E');
        } finally {
            if (previous) {
                shortcutStore.set(previous);
            }
        }
    });

    it('enters edit mode and commits a renamed project via blur', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        expect(input).toHaveFocus();
        expect(input).toHaveClass('h-[26px]');
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.blur(input);

        expect(renameProject).toHaveBeenLastCalledWith('New Name');
    });

    it('trims whitespace when committing', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        fireEvent.change(input, { target: { value: '   Spaced   ' } });
        fireEvent.blur(input);

        expect(renameProject).toHaveBeenLastCalledWith('Spaced');
    });

    it('does not rename when the trimmed value is empty', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.blur(input);

        expect(renameProject).not.toHaveBeenCalled();
    });

    it('does not rename when the value is unchanged', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        fireEvent.blur(input);

        expect(renameProject).not.toHaveBeenCalled();
    });

    it('commits on Enter key', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        fireEvent.change(input, { target: { value: 'Enter Name' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(renameProject).toHaveBeenLastCalledWith('Enter Name');
    });

    it('cancels editing on Escape without renaming', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        const input = await openRenameField();
        fireEvent.change(input, { target: { value: 'Discarded' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(renameProject).not.toHaveBeenCalled();
        // Edit input is gone, name readout is back.
        expect(screen.queryByDisplayValue('Discarded')).not.toBeInTheDocument();
    });

    it.each(['Enter', 'Escape'])('returns focus to the name key after %s', async (key) => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        const input = await openRenameField();

        // A key left to its default would go on to press the newly focused key and reopen the menu.
        const defaultAllowed = fireEvent.keyDown(input, { key });

        expect(defaultAllowed).toBe(false);
        expect(screen.getByTestId('project-name')).toHaveFocus();
    });

    it('leaves focus where it went after the rename field blurs', async () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        const input = await openRenameField();

        fireEvent.blur(input);

        expect(screen.getByTestId('project-name')).not.toHaveFocus();
    });

    it.each([
        { key: 'Enter', renames: 1 },
        { key: 'Escape', renames: 0 },
    ])('closes once when a blur follows $key before the field is gone', async ({ key, renames }) => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        const input = await openRenameField();
        fireEvent.change(input, { target: { value: 'Typed' } });

        act(() => {
            fireEvent.keyDown(input, { key });
            fireEvent.blur(input);
        });

        expect(renameProject).toHaveBeenCalledTimes(renames);
    });

    it('seeds the editor with the current name when re-opened', async () => {
        const { rerender } = renderWithTooltip(<ProjectName name="First" dirty={false} />);

        // Change the prop; opening the editor must seed with the new name, not a
        // stale value captured on first mount.
        rerender(
            <TooltipProvider>
                <ProjectName name="Second" dirty={false} />
            </TooltipProvider>
        );

        const input = await openRenameField();
        expect(input.value).toBe('Second');
    });

    it('neither saves nor opens the editor on a double-click', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.doubleClick(screen.getByText('My Song'));

        expect(saveProject).not.toHaveBeenCalled();
        expect(screen.queryByRole('textbox', { name: 'Project name' })).not.toBeInTheDocument();
    });
});
