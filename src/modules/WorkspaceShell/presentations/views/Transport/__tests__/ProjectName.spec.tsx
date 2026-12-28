import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { stylesheetRules } from '#/styles/testing/mainStylesheetRules';

import { ProjectName } from '../ProjectName';

const renameProject = vi.hoisted(() => vi.fn());
const saveProject = vi.hoisted(() => vi.fn());

vi.mock('#/modules/Project/useCases', () => ({
    renameProject,
    saveProject,
}));

const renderWithTooltip = (ui: React.ReactElement) => {
    return render(<TooltipProvider>{ui}</TooltipProvider>);
};

describe('ProjectName', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders the project name readout', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        expect(screen.getByText('My Song')).toBeInTheDocument();
    });

    it('keeps the whole of a long name on the truncated text', () => {
        const name = 'A maximum length project name that the bar cannot show in full';
        renderWithTooltip(<ProjectName name={name} dirty={false} />);

        // jsdom lays nothing out: this pins the ellipsis class and the title, not the drawn result.
        expect(screen.getByText(name)).toHaveClass('truncate', 'min-w-8');
        expect(screen.getByText(name)).toHaveAttribute('title', name);
    });

    it('stops clipping the name wrapper while the rename field is open, so its focus ring shows', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        fireEvent.click(screen.getByTestId('project-name'));
        const wrapper = screen.getByRole('textbox', { name: 'Project name' }).closest('.transport-bar__project-name');

        const overflowDeclarations = stylesheetRules().flatMap(({ selector, declarations }) =>
            declarations.filter(({ property }) => property === 'overflow').map(({ value }) => ({ selector, value }))
        );
        const onTheWrapper = overflowDeclarations.filter(({ selector }) => wrapper?.matches(selector));

        // In file order: the narrow bar clips the name, then lets the field's wrapper out again.
        expect(onTheWrapper.map(({ value }) => value)).toEqual(['hidden', 'visible']);
    });

    it('renders as the left segment of the project control', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        expect(screen.getByTestId('project-name')).toHaveClass(
            'daw-readout-well',
            'rounded-l-sm',
            'rounded-r-none',
            'border-r-0',
            'h-6',
            'hover:brightness-[1.06]'
        );
    });

    it('shows the dirty indicator only when dirty is true', () => {
        const { rerender } = renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        expect(screen.queryByTitle('Unsaved changes')).not.toBeInTheDocument();

        rerender(
            <TooltipProvider>
                <ProjectName name="My Song" dirty={true} />
            </TooltipProvider>
        );

        expect(screen.getByTitle('Unsaved changes')).toBeInTheDocument();
    });

    it('enters edit mode and commits a renamed project via blur', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));

        const input = screen.getByRole('textbox', { name: 'Project name' });
        fireEvent.change(input, { target: { value: 'New Name' } });
        fireEvent.blur(input);

        expect(renameProject).toHaveBeenLastCalledWith('New Name');
    });

    it('trims whitespace when committing', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));
        const input = screen.getByDisplayValue('My Song') as HTMLInputElement;
        fireEvent.change(input, { target: { value: '   Spaced   ' } });
        fireEvent.blur(input);

        expect(renameProject).toHaveBeenLastCalledWith('Spaced');
    });

    it('does not rename when the trimmed value is empty', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));
        const input = screen.getByDisplayValue('My Song') as HTMLInputElement;
        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.blur(input);

        expect(renameProject).not.toHaveBeenCalled();
    });

    it('does not rename when the value is unchanged', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));
        const input = screen.getByDisplayValue('My Song') as HTMLInputElement;
        fireEvent.blur(input);

        expect(renameProject).not.toHaveBeenCalled();
    });

    it('commits on Enter key', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));
        const input = screen.getByDisplayValue('My Song') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Enter Name' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(renameProject).toHaveBeenLastCalledWith('Enter Name');
    });

    it('cancels editing on Escape without renaming', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.click(screen.getByText('My Song'));
        const input = screen.getByDisplayValue('My Song') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Discarded' } });
        fireEvent.keyDown(input, { key: 'Escape' });

        expect(renameProject).not.toHaveBeenCalled();
        // Edit input is gone, name readout is back.
        expect(screen.queryByDisplayValue('Discarded')).not.toBeInTheDocument();
    });

    it.each(['Enter', 'Escape'])('returns focus to the name key after %s', (key) => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        fireEvent.click(screen.getByTestId('project-name'));

        // A key left to its default would go on to press the newly focused key and reopen the field.
        const defaultAllowed = fireEvent.keyDown(screen.getByRole('textbox', { name: 'Project name' }), { key });

        expect(defaultAllowed).toBe(false);
        expect(screen.getByTestId('project-name')).toHaveFocus();
    });

    it('leaves focus where it went after the rename field blurs', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        fireEvent.click(screen.getByTestId('project-name'));

        fireEvent.blur(screen.getByRole('textbox', { name: 'Project name' }));

        expect(screen.getByTestId('project-name')).not.toHaveFocus();
    });

    it.each([
        { key: 'Enter', renames: 1 },
        { key: 'Escape', renames: 0 },
    ])('closes once when a blur follows $key before the field is gone', ({ key, renames }) => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);
        fireEvent.click(screen.getByTestId('project-name'));
        const input = screen.getByRole('textbox', { name: 'Project name' });
        fireEvent.change(input, { target: { value: 'Typed' } });

        act(() => {
            fireEvent.keyDown(input, { key });
            fireEvent.blur(input);
        });

        expect(renameProject).toHaveBeenCalledTimes(renames);
    });

    it('seeds the editor with the current name when re-opened', () => {
        const { rerender } = renderWithTooltip(<ProjectName name="First" dirty={false} />);

        // Change the prop; opening the editor must seed with the new name, not a
        // stale value captured on first mount.
        rerender(
            <TooltipProvider>
                <ProjectName name="Second" dirty={false} />
            </TooltipProvider>
        );

        fireEvent.click(screen.getByText('Second'));
        expect(screen.getByDisplayValue<HTMLInputElement>('Second').value).toBe('Second');
    });

    it('triggers saveProject on double-click without entering edit mode', () => {
        renderWithTooltip(<ProjectName name="My Song" dirty={false} />);

        fireEvent.doubleClick(screen.getByText('My Song'));

        expect(saveProject).toHaveBeenCalledTimes(1);
        // Double-click does not open the editor (no input element rendered).
        expect(screen.queryByDisplayValue('My Song')).not.toBeInTheDocument();
    });
});
