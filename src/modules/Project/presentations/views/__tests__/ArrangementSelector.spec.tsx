import { act, render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { DropdownMenu, DropdownMenuContent } from '#/components/ui/dropdown-menu';

import { ArrangementSelector } from '../ArrangementSelector';

// Mock external dependencies
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => ({
        arrangements: [
            { id: 'arr-1', name: 'Arrangement 1' },
            { id: 'arr-2', name: 'Arrangement 2' },
        ],
        activeArrangementId: 'arr-1',
    })),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn() },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('../../../stores/arrangementStore', () => ({
    arrangementStore: { name: 'arrangementStore', value: null },
    defaultArrangementStoreState: { arrangements: [], activeArrangementId: 'default-arrangement' },
}));

vi.mock('../../../useCases/arrangement/renameArrangement', () => ({
    renameArrangement: vi.fn(),
}));

vi.mock('../../../useCases/arrangement/duplicateArrangement', () => ({
    duplicateArrangement: vi.fn(),
}));

vi.mock('../../../useCases/arrangement/createArrangement', () => ({
    createArrangement: vi.fn(),
}));

vi.mock('#/modules/Project/useCases/arrangement/switchArrangement', () => ({
    switchArrangement: vi.fn(),
}));

// Mock UI components
vi.mock('#/components/daw/DawCompactInput', () => ({
    DawCompactInput: ({
        value,
        onChange,
        onKeyDown,
        onBlur,
        ref,
    }: {
        value?: string;
        onChange?: React.ChangeEventHandler<HTMLInputElement>;
        onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
        onBlur?: React.FocusEventHandler<HTMLInputElement>;
        ref?: React.Ref<HTMLInputElement>;
    }) => (
        <input
            ref={ref}
            value={value}
            onChange={onChange}
            onKeyDown={onKeyDown}
            onBlur={onBlur}
            data-testid="compact-input"
        />
    ),
}));

const { useStore } = await import('#/infra/store/useStore');
const { logger } = await import('#/infra/logger/appLogger');
const { switchArrangement } = await import('#/modules/Project/useCases/arrangement/switchArrangement');
const { notifyUser } = await import('#/utils/Notification/notifyUser');
const { renameArrangement } = await import('../../../useCases/arrangement/renameArrangement');
const { duplicateArrangement } = await import('../../../useCases/arrangement/duplicateArrangement');

const onRenamingChange = vi.fn();

// A function, so that a rerender reaches the selector with fresh store values.
const onMenuOpenChange = vi.fn();

const menu = () => (
    <DropdownMenu open modal={false} onOpenChange={onMenuOpenChange}>
        <DropdownMenuContent>
            <ArrangementSelector onRenamingChange={onRenamingChange} />
        </DropdownMenuContent>
    </DropdownMenu>
);

const arrangementRow = (): HTMLElement => screen.getByRole('menuitem', { name: /^Arrangement: / });

const openArrangementMenu = (): void => {
    const row = arrangementRow();
    act(() => row.focus());
    fireEvent.keyDown(row, { key: 'ArrowRight' });
};

const radio = (name: RegExp): HTMLElement => screen.getByRole('menuitemradio', { name });
const item = (name: string): HTMLElement => screen.getByRole('menuitem', { name });
const arrangementMenu = (): HTMLElement | null => screen.queryByRole('menu', { name: 'Arrangement menu' });
const nameField = (): HTMLElement => screen.getByTestId('compact-input');

/** Radix moves roving focus on the next tick, so each key is awaited through its focus result. */
const pressAndExpectFocus = async (from: HTMLElement, key: string, expected: HTMLElement): Promise<void> => {
    fireEvent.keyDown(from, { key });
    await vi.waitFor(() => expect(expected).toHaveFocus());
};

describe('ArrangementSelector', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(switchArrangement).mockResolvedValue(undefined);
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-1', name: 'Arrangement 1' },
                { id: 'arr-2', name: 'Arrangement 2' },
            ],
            activeArrangementId: 'arr-1',
        });
    });

    it('offers New and Duplicate when there is only one arrangement', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [{ id: 'arr-1', name: 'Arrangement 1' }],
            activeArrangementId: 'arr-1',
        });

        render(menu());
        openArrangementMenu();

        expect(item('New Arrangement')).toBeVisible();
        expect(item('Duplicate Current')).toBeVisible();
    });

    it('should render selector when multiple arrangements exist', () => {
        render(menu());
        expect(arrangementRow()).toBeInTheDocument();
    });

    it('should display current arrangement name', () => {
        render(menu());
        expect(screen.getByText(/Arrangement 1/i)).toBeInTheDocument();
    });

    it('should show dropdown when clicked', () => {
        render(menu());
        openArrangementMenu();
        expect(arrangementMenu()).toBeInTheDocument();
    });

    it('should render all arrangements in dropdown', () => {
        render(menu());
        openArrangementMenu();
        // Use getAllByText since arrangement name appears in both selector and dropdown
        expect(screen.getAllByText('Arrangement 1').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('Arrangement 2')).toBeInTheDocument();
    });

    it('should call switchArrangement when arrangement is clicked', () => {
        render(menu());
        openArrangementMenu();
        fireEvent.click(radio(/Arrangement 2/i));
        expect(switchArrangement).toHaveBeenCalledWith('arr-2');
        // Switching leaves the list open.
        expect(arrangementMenu()).toBeInTheDocument();
    });

    it('exposes the checked arrangement and exactly one radio tab stop', async () => {
        render(menu());
        openArrangementMenu();
        await vi.waitFor(() => expect(radio(/Arrangement 1/i)).toHaveFocus());
        const arrangement1 = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        const arrangement2 = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });

        expect(arrangement1).toHaveAttribute('aria-checked', 'true');
        expect(arrangement2).toHaveAttribute('aria-checked', 'false');
        expect(arrangement1).toHaveAttribute('tabindex', '0');
        expect(arrangement2).toHaveAttribute('tabindex', '-1');
    });

    it('focuses the active rendered radio when opening with a non-first arrangement active', async () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-1', name: 'Arrangement 1' },
                { id: 'arr-2', name: 'Arrangement 2' },
            ],
            activeArrangementId: 'arr-2',
        });
        render(menu());

        openArrangementMenu();

        const activeRadio = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });
        await vi.waitFor(() => {
            expect(activeRadio).toHaveFocus();
        });
    });

    it('moves focus through every menu control in DOM order without switching arrangements', async () => {
        render(menu());
        openArrangementMenu();
        const arrangement1 = radio(/Arrangement 1/i);
        const arrangement2 = radio(/Arrangement 2/i);
        const rename1 = item('Rename Arrangement 1');
        const rename2 = item('Rename Arrangement 2');
        const newArrangement = item('New Arrangement');
        const duplicate = item('Duplicate Current');
        await vi.waitFor(() => expect(arrangement1).toHaveFocus());

        await pressAndExpectFocus(arrangement1, 'ArrowUp', duplicate);
        await pressAndExpectFocus(duplicate, 'ArrowDown', arrangement1);
        await pressAndExpectFocus(arrangement1, 'ArrowDown', rename1);
        await pressAndExpectFocus(rename1, 'ArrowDown', arrangement2);
        await pressAndExpectFocus(arrangement2, 'ArrowDown', rename2);
        await pressAndExpectFocus(rename2, 'ArrowDown', newArrangement);
        await pressAndExpectFocus(newArrangement, 'ArrowDown', duplicate);

        expect(arrangement1).toHaveAttribute('aria-checked', 'true');
        expect(arrangement2).toHaveAttribute('aria-checked', 'false');
        expect(switchArrangement).not.toHaveBeenCalled();
    });

    it('leaves arrow keys in a rename editor without changing selection', () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-1', name: 'Arrangement 1' },
                { id: 'arr-2', name: 'Arrangement 2' },
                { id: 'arr-3', name: 'Arrangement 3' },
            ],
            activeArrangementId: 'arr-1',
        });
        render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));
        const input = screen.getByTestId('compact-input');
        const arrangement1 = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        const arrangement3 = screen.getByRole('menuitemradio', { name: /Arrangement 3/i });
        expect(input).toHaveFocus();

        expect(fireEvent.keyDown(input, { key: 'ArrowDown', cancelable: true })).toBe(true);

        expect(input).toHaveFocus();
        expect(arrangement1).toHaveAttribute('aria-checked', 'true');
        expect(arrangement3).toHaveAttribute('aria-checked', 'false');
        expect(switchArrangement).not.toHaveBeenCalled();
    });

    it('restores focus to a replacement radio after the focused id disappears', async () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        const disappearingRadio = radio(/Arrangement 2/i);
        act(() => {
            disappearingRadio.focus();
        });
        expect(disappearingRadio).toHaveAttribute('tabindex', '0');
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'replacement-1', name: 'Replacement 1' },
                { id: 'replacement-2', name: 'Replacement 2' },
            ],
            activeArrangementId: 'replacement-2',
        });

        rerender(menu());

        const replacement1 = radio(/Replacement 1/i);
        const replacement2 = radio(/Replacement 2/i);
        expect(replacement2).toHaveFocus();
        expect(replacement2).toHaveAttribute('tabindex', '0');
        expect(replacement1).toHaveAttribute('tabindex', '-1');

        await pressAndExpectFocus(replacement2, 'ArrowUp', item('Rename Replacement 1'));
        await pressAndExpectFocus(item('Rename Replacement 1'), 'ArrowUp', replacement1);

        expect(replacement2).toHaveAttribute('aria-checked', 'true');
        expect(replacement1).toHaveAttribute('aria-checked', 'false');
    });

    it('recovers radio focus when replacement removes the arrangement being renamed', async () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-1', name: 'Arrangement 1' },
                { id: 'arr-2', name: 'Arrangement 2' },
                { id: 'arr-3', name: 'Arrangement 3' },
            ],
            activeArrangementId: 'arr-1',
        });
        const { rerender } = render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));
        expect(screen.getByTestId('compact-input')).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-3', name: 'Arrangement 3' },
                { id: 'arr-4', name: 'Arrangement 4' },
            ],
            activeArrangementId: 'arr-3',
        });

        rerender(menu());

        expect(screen.queryByTestId('compact-input')).toBeNull();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
        const arrangement3 = screen.getByRole('menuitemradio', { name: /Arrangement 3/i });
        const arrangement4 = screen.getByRole('menuitemradio', { name: /Arrangement 4/i });
        expect(arrangement3).toHaveFocus();

        await pressAndExpectFocus(arrangement3, 'ArrowDown', item('Rename Arrangement 3'));
        await pressAndExpectFocus(item('Rename Arrangement 3'), 'ArrowDown', arrangement4);

        expect(arrangement3).toHaveAttribute('aria-checked', 'true');
        expect(arrangement4).toHaveAttribute('aria-checked', 'false');
    });

    it('recovers radio focus when replacement removes a focused Rename button', async () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        const rename = screen.getByRole('menuitem', { name: 'Rename Arrangement 2' });
        act(() => {
            rename.focus();
        });
        expect(rename).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [
                { id: 'arr-1', name: 'Arrangement 1' },
                { id: 'arr-3', name: 'Arrangement 3' },
            ],
            activeArrangementId: 'arr-1',
        });

        rerender(menu());

        const arrangement1 = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        const arrangement3 = screen.getByRole('menuitemradio', { name: /Arrangement 3/i });
        expect(arrangement1).toHaveFocus();

        await pressAndExpectFocus(arrangement1, 'ArrowDown', item('Rename Arrangement 1'));
        await pressAndExpectFocus(item('Rename Arrangement 1'), 'ArrowDown', arrangement3);

        expect(arrangement1).toHaveAttribute('aria-checked', 'true');
        expect(arrangement3).toHaveAttribute('aria-checked', 'false');
    });

    it('retains focus on the surviving radio when a focused two-arrangement menu falls to one', () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        const disappearingRadio = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });
        act(() => {
            disappearingRadio.focus();
        });
        expect(disappearingRadio).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [{ id: 'arr-1', name: 'Arrangement 1' }],
            activeArrangementId: 'arr-1',
        });

        rerender(menu());

        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
        const survivingRadio = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        expect(survivingRadio).toBeVisible();
        expect(survivingRadio).toHaveFocus();
        expect(survivingRadio).toHaveAttribute('tabindex', '0');
    });

    it('retains focus on the surviving radio when an active rename editor falls to one arrangement', () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));
        expect(screen.getByTestId('compact-input')).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [{ id: 'arr-1', name: 'Arrangement 1' }],
            activeArrangementId: 'arr-1',
        });

        rerender(menu());

        expect(screen.queryByTestId('compact-input')).toBeNull();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
        const survivingRadio = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        expect(survivingRadio).toBeVisible();
        expect(survivingRadio).toHaveFocus();
        expect(survivingRadio).toHaveAttribute('tabindex', '0');
    });

    it('focuses New Arrangement when opening an empty menu', async () => {
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [],
            activeArrangementId: null,
        });
        render(menu());

        openArrangementMenu();

        const newArrangement = item('New Arrangement');
        expect(newArrangement).toBeVisible();
        await vi.waitFor(() => {
            expect(newArrangement).toHaveFocus();
        });
        expect(item('Duplicate Current')).toHaveAttribute('aria-disabled', 'true');
    });

    it('moves focus from Duplicate Current when the active arrangement disappears', () => {
        const arrangements = [
            { id: 'arr-1', name: 'Arrangement 1' },
            { id: 'arr-2', name: 'Arrangement 2' },
        ];
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements,
            activeArrangementId: 'arr-1',
        });
        const { rerender } = render(menu());
        openArrangementMenu();
        const duplicate = item('Duplicate Current');
        act(() => {
            duplicate.focus();
        });
        expect(duplicate).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements,
            activeArrangementId: 'missing',
        });

        rerender(menu());

        expect(duplicate).toHaveAttribute('aria-disabled', 'true');
        expect(item('New Arrangement')).toHaveFocus();
    });

    it('focuses New Arrangement when a focused two-arrangement menu becomes empty and recovers after growth', async () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        const disappearingRadio = radio(/Arrangement 2/i);
        act(() => {
            disappearingRadio.focus();
        });
        expect(disappearingRadio).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [],
            activeArrangementId: null,
        });

        rerender(menu());

        expect(arrangementMenu()).toBeInTheDocument();
        const newArrangement = item('New Arrangement');
        expect(newArrangement).toBeVisible();
        expect(newArrangement).toHaveFocus();

        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [{ id: 'arr-1', name: 'Arrangement 1' }],
            activeArrangementId: 'arr-1',
        });
        rerender(menu());

        const duplicate = item('Duplicate Current');
        const survivingRadio = radio(/Arrangement 1/i);
        await pressAndExpectFocus(newArrangement, 'ArrowDown', duplicate);
        await pressAndExpectFocus(duplicate, 'ArrowDown', survivingRadio);
        expect(survivingRadio).toHaveAttribute('aria-checked', 'true');
    });

    it('focuses New Arrangement when an active rename editor becomes empty', () => {
        const { rerender } = render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));
        expect(screen.getByTestId('compact-input')).toHaveFocus();
        (useStore as ReturnType<typeof vi.fn>).mockReturnValue({
            arrangements: [],
            activeArrangementId: null,
        });

        rerender(menu());

        expect(screen.queryByTestId('compact-input')).toBeNull();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
        const newArrangement = screen.getByRole('menuitem', { name: 'New Arrangement' });
        expect(newArrangement).toBeVisible();
        expect(newArrangement).toHaveFocus();
    });

    it('switches the focused arrangement with Enter or Space', () => {
        render(menu());
        openArrangementMenu();
        const arrangement = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });

        act(() => {
            arrangement.focus();
        });
        expect(arrangement).toHaveFocus();

        const enterNotCancelled = fireEvent.keyDown(arrangement, { key: 'Enter', cancelable: true });
        const spaceNotCancelled = fireEvent.keyDown(arrangement, { key: ' ', cancelable: true });

        expect(enterNotCancelled).toBe(false);
        expect(spaceNotCancelled).toBe(false);
        expect(switchArrangement).toHaveBeenCalledTimes(2);
        expect(switchArrangement).toHaveBeenNthCalledWith(1, 'arr-2');
        expect(switchArrangement).toHaveBeenNthCalledWith(2, 'arr-2');
    });

    it.each(['Enter', ' '])('opens the name field from a rename action on %j without switching', (key) => {
        render(menu());
        openArrangementMenu();
        const rename = item('Rename Arrangement 2');
        act(() => rename.focus());

        fireEvent.keyDown(rename, { key });

        expect(nameField()).toHaveValue('Arrangement 2');
        expect(switchArrangement).not.toHaveBeenCalled();
    });

    it('keeps rename siblings outside menuitemradio semantics while editing', () => {
        render(menu());
        openArrangementMenu();
        const arrangement = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });
        const rename = screen.getByRole('menuitem', { name: 'Rename Arrangement 2' });

        expect(arrangement.parentElement).toBe(rename.parentElement);
        expect(rename.closest('[role="menuitemradio"]')).toBeNull();

        fireEvent.click(rename);

        const input = screen.getByTestId('compact-input');
        expect(input.closest('[role="menuitemradio"]')).toBeNull();
        expect(screen.queryByRole('menuitemradio', { name: /Arrangement 2/i })).not.toBeInTheDocument();
        expect(screen.getByRole('menuitemradio', { name: /Arrangement 1/i })).toHaveAttribute('tabindex', '0');
    });

    it('reveals an inactive rename action when the arrow keys reach it', async () => {
        render(menu());
        openArrangementMenu();
        const rename = item('Rename Arrangement 2');
        await vi.waitFor(() => expect(radio(/Arrangement 1/i)).toHaveFocus());

        await pressAndExpectFocus(radio(/Arrangement 1/i), 'ArrowDown', item('Rename Arrangement 1'));
        await pressAndExpectFocus(item('Rename Arrangement 1'), 'ArrowDown', radio(/Arrangement 2/i));
        await pressAndExpectFocus(radio(/Arrangement 2/i), 'ArrowDown', rename);

        expect(rename).toHaveClass('opacity-0', 'group-hover:opacity-100', 'focus:opacity-100');
    });

    it('names each rename action after its arrangement', () => {
        render(menu());
        openArrangementMenu();

        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));

        expect(screen.getByTestId('compact-input')).toHaveValue('Arrangement 2');
    });

    it('should surface switchArrangement failures', async () => {
        const failure = new Error('recording flush failed');
        vi.mocked(switchArrangement).mockRejectedValueOnce(failure);
        render(menu());
        openArrangementMenu();

        fireEvent.click(radio(/Arrangement 2/i));

        await vi.waitFor(() => {
            expect(logger.error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Failed to switch arrangement "arr-2"',
                    cause: failure,
                })
            );
            expect(notifyUser).toHaveBeenCalledWith('Failed to switch to "Arrangement 2"', 'error');
        });
    });

    it('portals its menu out of the desktop titlebar drag region so rows stay clickable', () => {
        // The transport header is the window's drag region. A menu rendered
        // inside that row would need an app-region no-drag ancestor; this menu
        // is portaled to document.body so the window manager never sees the
        // press as a drag.
        render(<div className="desktop-titlebar-region--overlay">{menu()}</div>);
        openArrangementMenu();

        expect(radio(/Arrangement 2/i).closest('.desktop-titlebar-region--overlay')).toBeNull();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
    });

    it('portals its list into document body outside the menu above it', () => {
        render(menu());
        openArrangementMenu();

        const list = arrangementMenu();
        const parentMenu = arrangementRow().closest('[role="menu"]');
        expect(list).toBeInTheDocument();
        expect(parentMenu?.contains(list)).toBe(false);
        expect(document.body.contains(list)).toBe(true);
    });

    it('consumes Escape to dismiss the menu', () => {
        render(menu());
        openArrangementMenu();
        const list = screen.getByRole('menu', { name: 'Arrangement menu' });
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

        act(() => {
            list.dispatchEvent(escape);
        });

        // Escape in the list closes the whole Project menu, which takes the list with it.
        expect(onMenuOpenChange).toHaveBeenCalledWith(false);
        expect(escape.defaultPrevented).toBe(true);
    });

    it.each([
        {
            exit: 'Escape',
            exitRename: (input: HTMLElement) => {
                const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
                act(() => {
                    input.dispatchEvent(escape);
                });
            },
        },
        {
            exit: 'Enter',
            exitRename: (input: HTMLElement) => {
                fireEvent.keyDown(input, { key: 'Enter' });
            },
        },
    ])(
        'restores focus to an inactive arrangement after cancelling or submitting its rename with $exit',
        ({ exit, exitRename }) => {
            render(menu());
            openArrangementMenu();
            fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 2' }));
            const input = screen.getByTestId('compact-input');
            expect(input).toHaveFocus();
            fireEvent.change(input, { target: { value: 'Renamed inactive arrangement' } });

            exitRename(input);

            if (exit === 'Enter') {
                expect(renameArrangement).toHaveBeenCalledExactlyOnceWith('arr-2', 'Renamed inactive arrangement');
            } else {
                expect(renameArrangement).not.toHaveBeenCalled();
            }
            const arrangement2 = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });
            expect(screen.queryByTestId('compact-input')).toBeNull();
            expect(arrangement2).toHaveFocus();

            fireEvent.keyDown(arrangement2, { key: 'Enter' });

            expect(switchArrangement).toHaveBeenCalledExactlyOnceWith('arr-2');
        }
    );

    it('consumes the first Escape to cancel a rename and restores radio focus', async () => {
        render(menu());
        openArrangementMenu();
        const editButton = screen.getByRole('menuitem', { name: 'Rename Arrangement 1' });
        fireEvent.click(editButton);
        const input = screen.getByTestId('compact-input');
        const parentDismiss = vi.fn();
        window.addEventListener('keydown', parentDismiss);
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });

        act(() => {
            input.dispatchEvent(escape);
        });

        window.removeEventListener('keydown', parentDismiss);
        expect(screen.queryByTestId('compact-input')).toBeNull();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
        expect(escape.defaultPrevented).toBe(true);
        expect(parentDismiss).not.toHaveBeenCalled();
        const arrangement1 = screen.getByRole('menuitemradio', { name: /Arrangement 1/i });
        const arrangement2 = screen.getByRole('menuitemradio', { name: /Arrangement 2/i });
        expect(arrangement1).toHaveFocus();

        await pressAndExpectFocus(arrangement1, 'ArrowDown', item('Rename Arrangement 1'));
        await pressAndExpectFocus(item('Rename Arrangement 1'), 'ArrowDown', arrangement2);
    });

    it('keeps the rename when Escape cancels an IME composition', () => {
        render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 1' }));
        const input = screen.getByTestId('compact-input');

        fireEvent.keyDown(input, { key: 'Escape', isComposing: true });

        expect(screen.getByTestId('compact-input')).toBe(input);
        expect(input).toHaveFocus();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
    });

    it('does not steal focus when rename blur lands on another menu button', () => {
        render(menu());
        openArrangementMenu();
        fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Arrangement 1' }));
        const input = screen.getByTestId('compact-input');
        const newArrangement = screen.getByRole('menuitem', { name: 'New Arrangement' });
        expect(input).toHaveFocus();

        act(() => {
            newArrangement.focus();
        });

        expect(screen.queryByTestId('compact-input')).toBeNull();
        expect(newArrangement).toHaveFocus();
        expect(screen.getByRole('menu', { name: 'Arrangement menu' })).toBeInTheDocument();
    });

    it('should have New Arrangement button', () => {
        render(menu());
        openArrangementMenu();
        expect(screen.getByText(/New Arrangement/i)).toBeInTheDocument();
    });

    it('should have Duplicate Current button', () => {
        render(menu());
        openArrangementMenu();
        expect(screen.getByText(/Duplicate Current/i)).toBeInTheDocument();

        fireEvent.click(item('Duplicate Current'));

        expect(duplicateArrangement).toHaveBeenCalledExactlyOnceWith('arr-1');
    });

    it('keeps a half-typed name while the pointer crosses the menu', () => {
        render(menu());
        openArrangementMenu();
        fireEvent.click(item('Rename Arrangement 2'));
        expect(nameField()).toHaveFocus();
        fireEvent.change(nameField(), { target: { value: 'Half typ' } });

        fireEvent.pointerMove(item('New Arrangement'), { pointerType: 'mouse' });
        fireEvent.pointerOut(item('New Arrangement'), { pointerType: 'mouse' });

        expect(renameArrangement).not.toHaveBeenCalled();
        expect(onRenamingChange).toHaveBeenLastCalledWith(true);
    });
});
