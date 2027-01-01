import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type ConfirmPayload } from '#/utils/Notification/notificationEventBus';

import { ConfirmDialog } from '../ConfirmDialog';
import { DIALOG_SERVICE_LAYER } from '../dialogServiceLayer';
import { onConfirmation } from '../onConfirmation';

const confirmHandlerRef: {
    current: null | ((payload: ConfirmPayload) => void);
} = { current: null };

const mockEventBus = {
    on: (event: string, handler: (payload: ConfirmPayload) => void) => {
        if (event === 'ui.confirm') {
            confirmHandlerRef.current = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

type MessagePayload = Extract<ConfirmPayload, { message: string }>;

function makePayload(overrides: Partial<MessagePayload>): MessagePayload {
    return {
        id: 'confirm-1',
        message: 'Are you sure?',
        resolve: vi.fn(),
        ...overrides,
    };
}

async function renderAndGetHandler(): Promise<(payload: ConfirmPayload) => void> {
    confirmHandlerRef.current = null;
    render(<ConfirmDialog />);
    await waitFor(() => {
        expect(confirmHandlerRef.current).not.toBeNull();
    });
    return confirmHandlerRef.current!;
}

describe('ConfirmDialog', () => {
    beforeEach(() => {
        injectDependencies(onConfirmation, { eventBus: mockEventBus });
    });

    it('renders nothing until a ui.confirm event arrives, then shows the dialog', async () => {
        const fire = await renderAndGetHandler();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        act(() => {
            fire(makePayload({ title: 'Delete Track', message: 'This cannot be undone.' }));
        });

        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(screen.getByText('Delete Track')).toBeInTheDocument();
        expect(screen.getByText('This cannot be undone.')).toBeInTheDocument();
    });

    // jsdom lays nothing out, so this pins the classes that keep the buttons on screen.
    it("bounds a long message's height and lets it scroll", async () => {
        const fire = await renderAndGetHandler();
        const message = 'A branch name. '.repeat(200).trim();
        act(() => {
            fire(makePayload({ message }));
        });

        const text = screen.getByText(message).parentElement;
        expect(screen.getByRole('dialog')).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]');
        expect(text).toHaveClass('min-h-0', 'overflow-y-auto');
        expect(screen.getByText(message)).not.toHaveClass('overflow-y-auto');
        expect(text).not.toContainElement(screen.getByRole('button', { name: 'OK' }));
    });

    // As above: jsdom lays nothing out, so this pins what keeps a window with a long name on a small screen.
    it('caps the window and the title, and scrolls the title with the text above the buttons', async () => {
        const fire = await renderAndGetHandler();
        const title = `Delete “${'Bass'.repeat(80)}”?`;
        act(() => {
            fire(makePayload({ title }));
        });

        const text = screen.getByText(title).parentElement;
        expect(screen.getByRole('dialog')).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]');
        expect(screen.getByText(title)).toHaveClass('line-clamp-3');
        expect(screen.getByRole('dialog')).toHaveAccessibleName(title);
        expect(text).toHaveClass('min-h-0', 'overflow-y-auto');
        expect(text).toContainElement(screen.getByText('Are you sure?'));
        expect(text).not.toContainElement(screen.getByRole('button', { name: 'Cancel' }));
    });

    it('lists what goes and whether undo brings it back in two fixed lines, as the dialog description', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire({
                id: 'confirm-1',
                title: 'Delete “Bass”?',
                fate: {
                    removes: { what: 'The track', detail: 'and what is on it: 2 clips' },
                    undo: 'Brings it all back, until you leave this arrangement, branch or project',
                },
                resolve: vi.fn(),
            });
        });

        const dialog = screen.getByRole('dialog', { name: 'Delete “Bass”?' });
        expect(Array.from(dialog.querySelectorAll('dt'), (term) => term.textContent)).toEqual(['Removes', 'Undo']);
        expect(Array.from(dialog.querySelectorAll('dd'), (definition) => definition.textContent)).toEqual([
            'The trackand what is on it: 2 clips',
            'Brings it all back, until you leave this arrangement, branch or project',
        ]);
        expect(dialog).toHaveAccessibleDescription(/Removes.*The track.*2 clips.*Undo.*Brings it all back, until/);
    });

    it('lists the first three names a line each, counts the rest, and describes itself with every name', async () => {
        const fire = await renderAndGetHandler();
        const names = ['A', 'B', 'C', 'D', 'E'].map((letter) => ({ id: letter, name: `“${letter}”` }));
        act(() => {
            fire({
                id: 'confirm-1',
                title: 'Delete 5 branches?',
                fate: { removes: { names }, undo: 'Not possible' },
                resolve: vi.fn(),
            });
        });

        const dialog = screen.getByRole('dialog', { name: 'Delete 5 branches?' });
        const listed = dialog.querySelectorAll('dd [aria-hidden="true"] > *');
        expect(Array.from(listed, (line) => line.textContent)).toEqual(['“A”', '“B”', '“C”', 'and 2 more']);
        expect(screen.getByText('“A”')).toHaveClass('truncate');
        expect(screen.getByText('“A”, “B”, “C”, “D” and “E”')).toHaveClass('sr-only');
        expect(dialog).toHaveAccessibleDescription(/Removes.*“A”, “B”, “C”, “D” and “E”.*Undo.*Not possible/);
        expect(dialog).not.toHaveAccessibleDescription(/and 2 more/);
    });

    it('puts a second loss under the first, ahead of the undo line', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire({
                id: 'confirm-1',
                title: 'Delete 1 branch?',
                fate: {
                    removes: { names: [{ id: 'idea', name: '“Idea”' }] },
                    alsoRemoves: { what: 'Unsaved work in “Main”', detail: 'To keep it, cancel and save' },
                    undo: 'Not possible',
                },
                resolve: vi.fn(),
            });
        });

        const dialog = screen.getByRole('dialog', { name: 'Delete 1 branch?' });
        expect(Array.from(dialog.querySelectorAll('dt'), (term) => term.textContent)).toEqual(['Removes', 'Undo']);
        expect(dialog.querySelectorAll('dd')).toHaveLength(3);
        expect(dialog).toHaveAccessibleDescription(/“Idea”.*Unsaved work in “Main”.*cancel and save.*Undo/);
    });

    it('renders default OK/Cancel labels when none are provided', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({}));
        });

        expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    });

    it('renders custom confirm/cancel labels when provided', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ confirmLabel: 'Delete', cancelLabel: 'Keep it' }));
        });

        expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Keep it' })).toBeInTheDocument();
    });

    it('renders without a title when none is provided', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ message: 'No title here' }));
        });

        expect(screen.queryByRole('heading')).not.toBeInTheDocument();
        expect(screen.getByText('No title here')).toBeInTheDocument();
    });

    it('clicking confirm resolves true and closes the dialog', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });

        fireEvent.click(screen.getByRole('button', { name: 'OK' }));

        expect(resolve).toHaveBeenCalledWith(true);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('clicking cancel resolves false and closes the dialog', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

        expect(resolve).toHaveBeenCalledWith(false);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('pressing Enter confirms and pressing Escape cancels', async () => {
        const fire = await renderAndGetHandler();
        const firstResolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve: firstResolve }));
        });

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
        expect(firstResolve).toHaveBeenCalledWith(true);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        const secondResolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve: secondResolve }));
        });

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
        expect(secondResolve).toHaveBeenCalledWith(false);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    // A transient save failure opens Don’t save while the user is typing: a
    // stray Space or Enter must never pick the destructive answer.
    it('gives a danger confirmation Cancel as its initial focus and Enter on its content cancels', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(
                makePayload({
                    variant: 'danger',
                    title: 'Leave “Song” without saving?',
                    confirmLabel: 'Don’t save',
                    cancelLabel: 'Cancel',
                    resolve,
                })
            );
        });

        await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
        expect(screen.getByRole('button', { name: 'Don’t save' })).not.toHaveFocus();

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });

        expect(resolve).toHaveBeenCalledExactlyOnceWith(false);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('gives a default confirmation Cancel as its initial focus too', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({}));
        });

        await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    });

    // The launch screen and loading overlay sit at z-[9999] and the load-failure
    // overlay at z-[10000]; a question asked beneath them can never be answered.
    it('renders its content and scrim on the dialog-service layer above full-screen overlays', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ message: 'Layered' }));
        });

        expect(screen.getByRole('dialog').className).toContain(DIALOG_SERVICE_LAYER);
        expect(screen.getByRole('dialog').className).not.toContain('z-50');
        const scrim = document.querySelector('[data-slot="dialog-overlay"]');
        expect(scrim?.className).toContain(DIALOG_SERVICE_LAYER);
        expect(scrim?.className).not.toContain('z-50');
    });

    it('ignores keys other than Enter and Escape', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });

        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Tab' });

        expect(resolve).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('stops Delete from reaching the window shortcut layer while pending (#3602)', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ variant: 'danger', confirmLabel: 'Delete', resolve }));
        });
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        // Focus sits on the portaled dialog's own button: the keystroke must
        // be cut before window, where the global layer would delete the
        // selected arrangement clips with no confirmation.
        fireEvent.keyDown(screen.getByRole('button', { name: 'Delete' }), { key: 'Delete' });
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        expect(resolve).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('stops Backspace from reaching the window shortcut layer while pending (#3602)', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ variant: 'danger', confirmLabel: 'Delete', resolve }));
        });
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);
        fireEvent.keyDown(screen.getByRole('button', { name: 'Delete' }), { key: 'Backspace' });
        expect(windowKeyDown).not.toHaveBeenCalled();
        window.removeEventListener('keydown', windowKeyDown);
        expect(resolve).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('auto-resolves an overlapping pending confirmation to false when a second ui.confirm arrives', async () => {
        const fire = await renderAndGetHandler();
        const firstResolve = vi.fn();
        const secondResolve = vi.fn();

        act(() => {
            fire(makePayload({ id: 'confirm-1', message: 'First', resolve: firstResolve }));
        });
        act(() => {
            fire(makePayload({ id: 'confirm-2', message: 'Second', resolve: secondResolve }));
        });

        expect(firstResolve).toHaveBeenCalledWith(false);
        expect(secondResolve).not.toHaveBeenCalled();
        expect(screen.getByText('Second')).toBeInTheDocument();
        expect(screen.queryByText('First')).not.toBeInTheDocument();
    });

    // A replacing confirmation keeps the dialog content mounted, so the open
    // autofocus does not run again: focus left on the destructive button would
    // let Enter answer the second danger question true.
    it('moves focus back to Cancel when a second danger confirmation replaces an open one', async () => {
        const fire = await renderAndGetHandler();
        const secondResolve = vi.fn();
        act(() => {
            fire(makePayload({ id: 'confirm-1', variant: 'danger', confirmLabel: 'Delete', resolve: vi.fn() }));
        });
        await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
        screen.getByRole('button', { name: 'Delete' }).focus();
        expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();

        act(() => {
            fire(
                makePayload({
                    id: 'confirm-2',
                    message: 'Second',
                    variant: 'danger',
                    confirmLabel: 'Delete',
                    resolve: secondResolve,
                })
            );
        });

        await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' });
        expect(secondResolve).toHaveBeenCalledExactlyOnceWith(false);
    });

    // The act says the danger itself, so the window draws no coloured edge of its own.
    it('draws a destructive act as a danger key beside a bright Cancel, with no outline on the window', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ variant: 'danger', confirmLabel: 'Delete' }));
        });

        expect(screen.getByRole('dialog').className).not.toContain('outline-[var(--color-state-danger)]');
        expect(screen.getByRole('button', { name: 'Delete' })).toHaveAttribute('data-variant', 'destructive');
        expect(screen.getByRole('button', { name: 'Cancel' })).toHaveClass('text-text-primary');
    });

    it('draws the act of a harmless question as the main key, beside a quiet Cancel', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({}));
        });

        expect(screen.getByRole('button', { name: 'OK' })).toHaveAttribute('data-variant', 'primary');
        expect(screen.getByRole('button', { name: 'Cancel' })).not.toHaveClass('text-text-primary');
    });

    // jsdom lays nothing out, so this pins the classes that stack the keys and the order they stack in.
    it('lets the keys wrap, Cancel first, inside the marked foot', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ confirmLabel: 'Delete' }));
        });

        const foot = screen.getByRole('button', { name: 'Cancel' }).parentElement;
        expect(foot).toHaveAttribute('data-slot', 'dialog-footer');
        expect(foot).toHaveClass('flex-wrap', 'justify-end');
        expect(Array.from(foot?.children ?? [], (key) => key.textContent)).toEqual(['Cancel', 'Delete']);
    });

    it('pulls focus back to Cancel when something outside the open dialog takes it', async () => {
        render(<button type="button">Outside</button>);
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ variant: 'danger', confirmLabel: 'Delete' }));
        });
        const cancelButton = screen.getByRole('button', { name: 'Cancel' });
        await waitFor(() => {
            expect(cancelButton).toHaveFocus();
        });

        screen.getByRole('button', { name: 'Outside', hidden: true }).focus();

        expect(document.activeElement).toBe(cancelButton);
    });
});
