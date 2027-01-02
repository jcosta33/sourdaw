import { type ReactElement, useState } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { SIGNAL_SECTION_TINT_CLASS } from '#/components/daw/signalTintStyle';
import { scratchPadStore } from '#/modules/Arrangement/stores';
import { FILLED_SHAPE_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { liftSignalColor } from '#/utils/UI/signalInk';

import { ScratchPadView } from '../ScratchPadView';

let mockScratchPadState: { sections: Array<Record<string, unknown>> } = { sections: [] };

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => mockScratchPadState),
}));

const clearScratchPad = vi.fn();
const captureArrangementToScratchPad = vi.fn();
const commitScratchPadToArrangement = vi.fn();
const executeUserAppAction = vi.fn();

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: (...args: unknown[]) => executeUserAppAction(...args),
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    clearScratchPad: (...args: unknown[]) => clearScratchPad(...args),
    captureArrangementToScratchPad: (...args: unknown[]) => captureArrangementToScratchPad(...args),
    commitScratchPadToArrangement: (...args: unknown[]) => commitScratchPadToArrangement(...args),
}));

const sectionA = { id: 's1', name: 'Verse', startBeat: 0, endBeat: 8, color: 'oklch(0.5 0.1 260)', order: 0 };
const sectionB = { id: 's2', name: 'Chorus', startBeat: 8, endBeat: 16, color: 'oklch(0.55 0.12 10)', order: 1 };

function ScratchPadCloseHarness(): ReactElement {
    const [open, setOpen] = useState(true);
    return (
        <>
            {open ? (
                <ScratchPadView
                    height={160}
                    collapsed={false}
                    onCollapsedChange={vi.fn()}
                    onToggle={() => setOpen(false)}
                />
            ) : null}
            <main data-focus-landmark="" tabIndex={-1}>
                Workspace
            </main>
        </>
    );
}

function ScratchPadUnmountHarness({ open }: { open: boolean }): ReactElement {
    return (
        <>
            {open ? (
                <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
            ) : null}
            <button type="button">Elsewhere</button>
            <main data-focus-landmark="" tabIndex={-1}>
                Workspace
            </main>
        </>
    );
}

const sectionBlock = (id: string): HTMLElement => {
    const block = document.querySelector<HTMLElement>(`[data-scratch-pad-section="${id}"]`);
    if (!block) {
        throw new Error(`Expected the scratch pad section ${id}`);
    }
    return block;
};

const firstEnabledMenuEntry = (menu: HTMLElement): HTMLElement => {
    const entries = Array.from(
        menu.querySelectorAll<HTMLElement>(
            'button, a[href], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'
        )
    );
    const entry = entries.find(
        (candidate) => !candidate.hasAttribute('disabled') && candidate.getAttribute('aria-disabled') !== 'true'
    );
    if (!entry) {
        throw new Error('Expected the menu to have an enabled entry');
    }
    return entry;
};

describe('ScratchPadView', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        scratchPadStore.set({ sections: [] });
        mockScratchPadState = { sections: [] };
    });

    it('shows the empty-state hint and hides Apply/Clear when there are no sections', () => {
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        expect(screen.getByText(/Click "Capture" to snapshot/)).toBeInTheDocument();
        expect(screen.queryByTitle('Apply scratch pad to main arrangement')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('Clear scratch pad')).not.toBeInTheDocument();
    });

    it('tells an empty pad how to fill it without promising a drag', () => {
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(screen.getByText('Click "Capture" to snapshot the current arrangement')).toBeInTheDocument();
        expect(screen.queryByText(/drag/i)).not.toBeInTheDocument();
    });

    it('titles the panel in the shared header band, in mixed case and with no grip', () => {
        const { container } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const title = screen.getByText('Scratch Pad');

        expect(title.closest('[data-slot="header-band"]')).not.toBeNull();
        expect(title).not.toHaveClass('uppercase');
        expect(title).not.toHaveClass('tracking-wider');
        expect(container.querySelector('.lucide-grip-horizontal')).toBeNull();
    });

    it('draws a section block as a square section box with no brightness hover', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        const block = sectionBlock('s1');

        expect(block).toHaveClass(...SIGNAL_SECTION_TINT_CLASS.split(' '));
        expect(block.className).not.toMatch(/rounded|brightness/);
    });

    it('dispatches captureScratchPad through the command bus when Capture is clicked', () => {
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.click(screen.getByText('Capture'));
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'captureScratchPad' });
        expect(captureArrangementToScratchPad).not.toHaveBeenCalled();
    });

    it('renders sections with their name and beat duration, using fallback color for the placeholder', () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        expect(screen.getByText('Verse')).toBeInTheDocument();
        expect(screen.getByText('Chorus')).toBeInTheDocument();
        expect(screen.getAllByText('8 beats')).toHaveLength(2);

        const verseBlock = screen.getByText('Verse').closest('div')!;
        expect(verseBlock.style.getPropertyValue('--signal')).toBe(liftSignalColor('oklch(0.40 0.08 260)'));
        const chorusBlock = screen.getByText('Chorus').closest('div')!;
        expect(chorusBlock.style.getPropertyValue('--signal')).toBe(liftSignalColor('oklch(0.55 0.12 10)'));
    });

    it('colours a block with no colour of its own by its place, starting over after the sixth', () => {
        mockScratchPadState = {
            sections: Array.from({ length: 7 }, (_, order) => ({ ...sectionA, id: `s${String(order)}`, order })),
        };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        const shown = mockScratchPadState.sections.map((_, order) =>
            sectionBlock(`s${String(order)}`).style.getPropertyValue('--signal')
        );

        expect(shown).toEqual(
            [260, 150, 30, 330, 200, 80, 260].map((hue) => liftSignalColor(`oklch(0.40 0.08 ${String(hue)})`))
        );
    });

    it('keeps an edge on a section block under forced colours', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(screen.getByTitle('Verse — 8 beats')).toHaveClass(...FILLED_SHAPE_EDGE_CLASS_NAME.split(' '));
    });

    it('dispatches commitScratchPad and clearScratchPad through the command bus from the header buttons', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.click(screen.getByText('Apply'));
        expect(executeUserAppAction).toHaveBeenLastCalledWith({ type: 'commitScratchPad' });
        fireEvent.click(screen.getByLabelText('Clear scratch pad'));
        expect(executeUserAppAction).toHaveBeenLastCalledWith({ type: 'clearScratchPad' });
        expect(commitScratchPadToArrangement).not.toHaveBeenCalled();
        expect(clearScratchPad).not.toHaveBeenCalled();
    });

    it('asks its owner to collapse and to expand instead of holding that state itself', () => {
        const onCollapsedChange = vi.fn();
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={onCollapsedChange} onToggle={vi.fn()} />
        );
        fireEvent.click(screen.getByLabelText('Collapse scratch pad'));
        expect(onCollapsedChange).toHaveBeenLastCalledWith(true);

        rerender(<ScratchPadView height={160} collapsed onCollapsedChange={onCollapsedChange} onToggle={vi.fn()} />);
        fireEvent.click(screen.getByLabelText('Expand scratch pad'));
        expect(onCollapsedChange).toHaveBeenLastCalledWith(false);
    });

    it('renders only its 30px header strip while collapsed, and its full height otherwise', () => {
        mockScratchPadState = { sections: [sectionA] };
        const { container, rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        expect(container.firstElementChild).toHaveStyle({ height: '160px' });
        expect(screen.getByText('Verse')).toBeInTheDocument();

        rerender(<ScratchPadView height={160} collapsed onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        expect(container.firstElementChild).toHaveStyle({ height: '30px' });
        expect(screen.queryByText('Verse')).not.toBeInTheDocument();
    });

    it('calls onToggle when the close button is clicked', () => {
        const onToggle = vi.fn();
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={onToggle} />);
        fireEvent.click(screen.getByLabelText('Close scratch pad'));
        expect(onToggle).toHaveBeenCalled();
    });

    it('uses the inline focus treatment when editing a section name', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));

        const input = screen.getByRole('textbox');
        expect(input).toHaveFocus();
        expect(input).toHaveClass('focus-visible:not-aria-invalid:border-ring', 'focus-visible:daw-forced-focus');
    });

    it('renames a section on double-click + Enter, focusing the input', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));

        const input = screen.getByRole('textbox');
        expect(input).toHaveFocus();

        fireEvent.change(input, { target: { value: 'Intro' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'renameScratchPadSection',
            payload: { sectionId: 's1', name: 'Intro' },
        });
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    // user-event is not a dependency. A typed character replaces the field's
    // current selection, which a change event with a fixed value would ignore.
    const typeCharacter = (input: HTMLInputElement, character: string): void => {
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? input.value.length;
        fireEvent.change(input, {
            target: { value: `${input.value.slice(0, start)}${character}${input.value.slice(end)}` },
        });
    };

    it('keeps both letters when two are typed into the name field', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        const input = screen.getByRole<HTMLInputElement>('textbox');

        typeCharacter(input, 'I');
        typeCharacter(input, 'n');

        expect(input).toHaveValue('In');
    });

    it('keeps the typed name on a double-click in the field, and still renames another section', () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Intro' } });

        fireEvent.doubleClick(screen.getByRole('textbox'));

        expect(screen.getByRole('textbox')).toHaveValue('Intro');

        fireEvent.doubleClick(screen.getByText('Chorus'));

        expect(screen.getByRole('textbox')).toHaveValue('Chorus');
    });

    it('cancels renaming on Escape without committing', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Intro' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(screen.getByText('Verse')).toBeInTheDocument();
    });

    it('does not rename when the trimmed value is empty', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('opens a context menu with Rename, Color, Move and Delete actions', () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));

        expect(screen.getByRole('button', { name: 'Rename…' })).toBeInTheDocument();
        expect(screen.getByText('Color')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Move Left' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Move Right' })).not.toBeDisabled();
        expect(screen.getByText('Delete')).toBeInTheDocument();
    });

    it('sets a section color from the context menu swatches and closes the menu', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));
        fireEvent.click(screen.getByLabelText('Set color sage'));

        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'setScratchPadSectionColor',
            payload: { sectionId: 's1', color: 'oklch(0.40 0.08 150)' },
        });
        expect(screen.queryByText('Color')).not.toBeInTheDocument();
    });

    it.each([
        ['blue', 'oklch(0.40 0.08 260)'],
        ['sage', 'oklch(0.40 0.08 150)'],
        ['coral', 'oklch(0.40 0.08 30)'],
        ['rose', 'oklch(0.40 0.08 330)'],
        ['teal', 'oklch(0.40 0.08 200)'],
        ['amber', 'oklch(0.40 0.08 80)'],
    ])('names the %s chip by its colour and stores that colour unchanged', (name, color) => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));

        fireEvent.click(screen.getByRole('button', { name: `Set color ${name}` }));

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'setScratchPadSectionColor',
            payload: { sectionId: 's1', color },
        });
    });

    it('marks only the chip of the stored colour as chosen', () => {
        mockScratchPadState = { sections: [{ ...sectionA, color: 'oklch(0.40 0.08 150)' }] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));

        expect(screen.getByRole('button', { name: 'Set color sage' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Set color blue' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('reorders sections left/right from the context menu, respecting the disabled edges', () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Chorus'));
        fireEvent.click(screen.getByText('Move Left'));
        expect(executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'reorderScratchPadSection',
            payload: { sectionId: 's2', direction: 'left' },
        });

        fireEvent.contextMenu(screen.getByText('Verse'));
        fireEvent.click(screen.getByText('Move Right'));
        expect(executeUserAppAction).toHaveBeenLastCalledWith({
            type: 'reorderScratchPadSection',
            payload: { sectionId: 's1', direction: 'right' },
        });
    });

    it('opens the rename input from the context menu Rename action', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));
        fireEvent.click(screen.getByText('Rename…'));

        expect(screen.getByDisplayValue('Verse')).toBeInTheDocument();
        expect(screen.queryByText('Color')).not.toBeInTheDocument();
    });

    it('removes a section when Delete is clicked in the context menu', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));
        fireEvent.click(screen.getByText('Delete'));
        expect(executeUserAppAction).toHaveBeenCalledWith({
            type: 'removeScratchPadSection',
            payload: { sectionId: 's1' },
        });
    });

    it.each([
        { deleted: 's1', from: [sectionA, sectionB], left: [sectionB], target: 'the next block' },
        { deleted: 's2', from: [sectionA, sectionB], left: [sectionA], target: 'the previous block' },
        { deleted: 's1', from: [sectionA], left: [], target: 'Capture' },
    ])('moves focus to $target after a delete from the menu', async ({ deleted, from, left }) => {
        mockScratchPadState = { sections: from };
        scratchPadStore.set({ sections: from });
        executeUserAppAction.mockImplementationOnce(() => {
            scratchPadStore.set({ sections: left });
            return Promise.resolve();
        });
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        // A right press focuses the block before its menu opens, so the closing menu hands focus back to it.
        const menuTarget = sectionBlock(deleted);
        menuTarget.focus();
        fireEvent.contextMenu(menuTarget);

        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        expect(menuTarget).toHaveFocus();
        await executeUserAppAction.mock.results.at(-1)?.value;
        mockScratchPadState = { sections: left };
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        const [neighbour] = left;
        let expected: HTMLElement;
        if (neighbour) {
            expected = sectionBlock(neighbour.id);
        } else {
            expected = screen.getByRole('button', { name: 'Capture' });
        }
        expect(expected).toHaveFocus();
    });

    it('leaves focus on a control the musician moved to before the deleted block left', async () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        scratchPadStore.set({ sections: [sectionA, sectionB] });
        executeUserAppAction.mockImplementationOnce(() => {
            scratchPadStore.set({ sections: [sectionB] });
            return Promise.resolve();
        });
        const { rerender } = render(
            <>
                <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
                <button type="button">Elsewhere</button>
            </>
        );
        const menuTarget = sectionBlock('s1');
        menuTarget.focus();
        fireEvent.contextMenu(menuTarget);
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();
        await executeUserAppAction.mock.results.at(-1)?.value;

        mockScratchPadState = { sections: [sectionB] };
        rerender(
            <>
                <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
                <button type="button">Elsewhere</button>
            </>
        );

        expect(menuTarget).not.toBeInTheDocument();
        expect(elsewhere).toHaveFocus();
    });

    it('arms no focus move for a delete of a block that has already left', async () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        scratchPadStore.set({ sections: [sectionA, sectionB] });
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const menuTarget = sectionBlock('s1');
        menuTarget.focus();
        fireEvent.contextMenu(menuTarget);

        // The block leaves under its open menu, as when a collaborator deletes it.
        mockScratchPadState = { sections: [sectionB] };
        scratchPadStore.set({ sections: [sectionB] });
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        await executeUserAppAction.mock.results.at(-1)?.value;

        // A later change to the pad is what an armed move would act on.
        mockScratchPadState = { sections: [sectionB] };
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'removeScratchPadSection',
            payload: { sectionId: 's1' },
        });
        expect(document.activeElement).toBe(document.body);
    });

    it('does not move focus when a refused delete is followed by the block leaving another way', async () => {
        mockScratchPadState = { sections: [sectionA, sectionB] };
        scratchPadStore.set({ sections: [sectionA, sectionB] });
        executeUserAppAction.mockResolvedValueOnce(undefined);
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const menuTarget = sectionBlock('s1');
        menuTarget.focus();
        fireEvent.contextMenu(menuTarget);
        fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
        await executeUserAppAction.mock.results.at(-1)?.value;

        mockScratchPadState = { sections: [sectionB] };
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(document.activeElement).toBe(document.body);
    });

    it('closes an open context menu on an outside click', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));
        expect(screen.getByText('Delete')).toBeInTheDocument();

        fireEvent.mouseDown(document.body);
        expect(screen.queryByText('Delete')).not.toBeInTheDocument();
    });

    // The global shortcut layer gates Delete / Backspace on
    // closest('[role="menu"]') (#3618). The menu's buttons are tab-focusable,
    // so without a menu-role ancestor a Delete from inside would fall through
    // and delete the arrangement clips behind the open menu.
    it('context menu items sit inside a [role="menu"] surface', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.contextMenu(screen.getByText('Verse'));

        expect(screen.getByText('Delete').closest('[role="menu"]')).not.toBeNull();
    });

    const openSectionMenu = (): { opener: HTMLElement; menu: HTMLElement; entry: HTMLElement } => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        const opener = screen.getByRole('button', { name: 'Close scratch pad' });
        opener.focus();
        fireEvent.contextMenu(screen.getByText('Verse'));
        const menu = screen.getByRole('menu');
        return { opener, menu, entry: firstEnabledMenuEntry(menu) };
    };

    it('moves focus into the context menu when it opens', () => {
        const { entry } = openSectionMenu();

        expect(entry).toHaveFocus();
    });

    it('closes the context menu on Escape', () => {
        const { entry } = openSectionMenu();

        fireEvent.keyDown(entry, { key: 'Escape' });

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('returns focus to where it was when the context menu closes', () => {
        const { opener } = openSectionMenu();
        const rename = screen.getByText('Rename…').closest('button')!;
        rename.focus();

        fireEvent.keyDown(rename, { key: 'Escape' });

        expect(opener).toHaveFocus();
    });

    it('closes the context menu opened from a focused control on an outside click', () => {
        openSectionMenu();

        fireEvent.mouseDown(document.body);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('leaves focus in the name field after Rename, not on the opener', () => {
        openSectionMenu();
        const rename = screen.getByText('Rename…').closest('button')!;
        rename.focus();

        fireEvent.click(rename);

        expect(screen.getByRole('textbox')).toHaveFocus();
        expect(executeUserAppAction).not.toHaveBeenCalled();
    });

    it('hands focus to Capture when Clear removes the focused control and the sections', async () => {
        mockScratchPadState = { sections: [sectionA] };
        scratchPadStore.set({ sections: [sectionA] });
        executeUserAppAction.mockImplementationOnce(() => {
            scratchPadStore.set({ sections: [] });
            return Promise.resolve();
        });
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const clear = screen.getByLabelText('Clear scratch pad');
        clear.focus();
        fireEvent.click(clear);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearScratchPad' });
        await executeUserAppAction.mock.results.at(-1)?.value;

        mockScratchPadState = { sections: [] };
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'Capture' })).toHaveFocus();
    });

    it('leaves focus on Clear when a clear leaves the sections in place', async () => {
        mockScratchPadState = { sections: [sectionA] };
        scratchPadStore.set({ sections: [sectionA] });
        executeUserAppAction.mockResolvedValueOnce(undefined);
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const clear = screen.getByLabelText('Clear scratch pad');
        clear.focus();
        fireEvent.click(clear);
        await executeUserAppAction.mock.results.at(-1)?.value;

        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(clear).toHaveFocus();
        expect(screen.getByRole('button', { name: 'Capture' })).not.toHaveFocus();
    });

    it('does not focus Capture after a refused Clear when a later non-Clear action empties the sections', async () => {
        mockScratchPadState = { sections: [sectionA] };
        scratchPadStore.set({ sections: [sectionA] });
        executeUserAppAction.mockResolvedValueOnce(undefined);
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const clear = screen.getByLabelText('Clear scratch pad');
        clear.focus();
        fireEvent.click(clear);
        expect(executeUserAppAction).toHaveBeenCalledWith({ type: 'clearScratchPad' });
        await executeUserAppAction.mock.results.at(-1)?.value;
        expect(scratchPadStore.value?.sections).toHaveLength(1);
        expect(clear).toHaveFocus();

        mockScratchPadState = { sections: [] };
        scratchPadStore.set({ sections: [] });
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(screen.queryByLabelText('Clear scratch pad')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Capture' })).not.toHaveFocus();
        expect(document.activeElement).toBe(document.body);
    });

    it('does not focus Capture when sections empty while Clear was only focused', () => {
        mockScratchPadState = { sections: [sectionA] };
        const { rerender } = render(
            <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
        );
        const clear = screen.getByLabelText('Clear scratch pad');
        clear.focus();
        expect(clear).toHaveFocus();
        expect(executeUserAppAction).not.toHaveBeenCalled();

        mockScratchPadState = { sections: [] };
        rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

        expect(screen.queryByLabelText('Clear scratch pad')).not.toBeInTheDocument();
        expect(document.activeElement).toBe(document.body);
        expect(screen.getByRole('button', { name: 'Capture' })).not.toHaveFocus();
    });

    it('focuses the workspace landmark when Close unmounts the panel', () => {
        render(<ScratchPadCloseHarness />);
        const close = screen.getByLabelText('Close scratch pad');
        close.focus();

        fireEvent.click(close);

        expect(screen.queryByLabelText('Close scratch pad')).not.toBeInTheDocument();
        expect(screen.getByText('Workspace')).toHaveFocus();
    });

    it('leaves focus on another control when Close is activated but focus moved before the panel left', () => {
        const { rerender } = render(<ScratchPadUnmountHarness open />);
        const close = screen.getByLabelText('Close scratch pad');
        close.focus();
        fireEvent.click(close);
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();

        rerender(<ScratchPadUnmountHarness open={false} />);

        expect(elsewhere).toHaveFocus();
    });

    it('returns focus to the programmatically focusable section block when Enter renames', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        const input = screen.getByRole('textbox');
        input.focus();
        fireEvent.change(input, { target: { value: 'Intro' } });

        fireEvent.keyDown(input, { key: 'Enter' });

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameScratchPadSection',
            payload: { sectionId: 's1', name: 'Intro' },
        });
        const block = sectionBlock('s1');
        expect(block).toHaveFocus();
        expect(block).toHaveAttribute('tabindex', '-1');
    });

    it('returns focus to the section block when Escape cancels the rename', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
        fireEvent.doubleClick(screen.getByText('Verse'));
        const input = screen.getByRole('textbox');
        input.focus();
        fireEvent.change(input, { target: { value: 'Intro' } });

        fireEvent.keyDown(input, { key: 'Escape' });

        expect(executeUserAppAction).not.toHaveBeenCalled();
        expect(sectionBlock('s1')).toHaveFocus();
        expect(screen.getByText('Verse')).toBeInTheDocument();
    });

    it('commits a rename on blur to another control without taking its focus', () => {
        mockScratchPadState = { sections: [sectionA] };
        render(
            <>
                <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
                <button type="button">Elsewhere</button>
            </>
        );
        fireEvent.doubleClick(screen.getByText('Verse'));
        const input = screen.getByRole('textbox');
        input.focus();
        fireEvent.change(input, { target: { value: 'Intro' } });

        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        elsewhere.focus();

        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
            type: 'renameScratchPadSection',
            payload: { sectionId: 's1', name: 'Intro' },
        });
        expect(elsewhere).toHaveFocus();
        expect(sectionBlock('s1')).not.toHaveFocus();
    });

    // The global shortcut layer listens on `window` and leaves alone a key that
    // was prevented; unclaimed, Delete removes the selected timeline clips.
    describe('keys on a section block', () => {
        const windowKeydown = vi.fn();

        beforeEach(() => {
            mockScratchPadState = { sections: [sectionA] };
            window.addEventListener('keydown', windowKeydown);
        });

        afterEach(() => {
            window.removeEventListener('keydown', windowKeydown);
        });

        it.each(['Delete', 'Backspace'])('keeps %s from the shortcuts behind the pad', (key) => {
            render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

            const notPrevented = fireEvent.keyDown(sectionBlock('s1'), { key });

            expect(notPrevented).toBe(false);
            expect(windowKeydown).not.toHaveBeenCalled();
            expect(executeUserAppAction).not.toHaveBeenCalled();
        });

        const otherShortcutKeys = [{ key: ' ' }, { key: 'z', metaKey: true }, { key: 's', ctrlKey: true }];

        it.each(otherShortcutKeys)('lets $key through to the shortcuts', (init) => {
            render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);

            const notPrevented = fireEvent.keyDown(sectionBlock('s1'), init);

            expect(notPrevented).toBe(true);
            expect(windowKeydown).toHaveBeenCalledOnce();
        });

        it.each(['Delete', 'Backspace'])('claims %s on Capture after the last block is deleted', async (key) => {
            scratchPadStore.set({ sections: [sectionA] });
            executeUserAppAction.mockImplementationOnce(() => {
                scratchPadStore.set({ sections: [] });
                return Promise.resolve();
            });
            const { rerender } = render(
                <ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />
            );
            const menuTarget = sectionBlock('s1');
            menuTarget.focus();
            fireEvent.contextMenu(menuTarget);
            fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
            await executeUserAppAction.mock.results.at(-1)?.value;
            mockScratchPadState = { sections: [] };
            rerender(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
            const capture = screen.getByRole('button', { name: 'Capture' });
            expect(capture).toHaveFocus();

            const notPrevented = fireEvent.keyDown(capture, { key });

            expect(notPrevented).toBe(false);
            expect(windowKeydown).not.toHaveBeenCalled();
        });

        it.each(['Delete', 'Backspace'])('leaves %s to the name field for editing text', (key) => {
            render(<ScratchPadView height={160} collapsed={false} onCollapsedChange={vi.fn()} onToggle={vi.fn()} />);
            fireEvent.doubleClick(screen.getByText('Verse'));

            const notPrevented = fireEvent.keyDown(screen.getByRole('textbox'), { key });

            expect(notPrevented).toBe(true);
            expect(screen.getByRole('textbox')).toHaveValue('Verse');
        });
    });
});
