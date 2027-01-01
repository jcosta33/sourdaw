import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogTitle } from '#/components/ui/dialog';
import { useModalSurface } from '#/components/ui/useModalSurface';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotificationAction, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { NotificationHistory } from '../NotificationHistory';
import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

const notifyHandlerRef: { current: null | ((payload: NotifyPayload) => void) } = { current: null };

function notify(
    message: string,
    level: NotifyPayload['level'],
    action?: NotificationAction,
    secondaryActions?: readonly NotificationAction[]
): void {
    act(() => {
        notifyHandlerRef.current!({ message, level, action, secondaryActions });
    });
}

const queryToast = (): HTMLElement | null => screen.queryByTestId('notification-toast');

const getToast = (): HTMLElement => screen.getByTestId('notification-toast');

const getDismiss = (): HTMLElement => within(getToast()).getByRole('button', { name: 'Dismiss notification' });

const advance = (milliseconds: number): void => {
    act(() => {
        vi.advanceTimersByTime(milliseconds);
    });
};

async function showNotice(action?: NotificationAction): Promise<HTMLElement> {
    notifyHandlerRef.current = null;
    render(<NotificationToast />);
    await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());
    notify('Too long to detect', 'error', action);
    return getToast();
}

const ToastBesideDialog = ({
    dialogOpen,
    onDialogOpenChange,
}: {
    dialogOpen: boolean;
    onDialogOpenChange?: (open: boolean) => void;
}) => (
    <>
        <NotificationToast />
        <NotificationHistory renderTrigger={(label) => <button type="button">{label}</button>} />
        <Dialog open={dialogOpen} onOpenChange={onDialogOpenChange}>
            <DialogContent aria-describedby={undefined}>
                <DialogTitle>Rename track</DialogTitle>
            </DialogContent>
        </Dialog>
    </>
);

const mockEventBus = {
    on: (event: string, handler: (payload: NotifyPayload) => void) => {
        if (event === 'ui.notify') {
            notifyHandlerRef.current = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

describe('NotificationToast', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('stands at the bottom right above the status bar, and left of another window that stands there', () => {
        render(<NotificationToast />);
        notify('Hello', 'warning');

        const toast = screen.getByRole('region', { name: 'Notice' });
        expect(toast).toBe(getToast());
        expect(toast).toHaveAttribute('data-notice-toast');
        expect(toast.className).toContain('right-3');
        expect(toast.className).toContain('bottom-[38px]');
        expect(toast.className).toContain('min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]');
        expect(toast.className).not.toContain('left-1/2');
        expect(toast.className).toContain('z-[10000]');
        expect(toast.className).toContain('pointer-events-auto');
        expect(screen.getByRole('status')).toHaveTextContent('Hello');
    });

    it('marks each level with its own decorative icon and colour, with no level-coloured edge', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());

        const cases: Array<{ level: NotifyPayload['level']; iconClass: string; colorClass: string }> = [
            { level: 'info', iconClass: 'lucide-info', colorClass: 'text-text-tertiary' },
            { level: 'success', iconClass: 'lucide-check', colorClass: 'text-state-success' },
            { level: 'warning', iconClass: 'lucide-triangle-alert', colorClass: 'text-state-warning' },
            { level: 'error', iconClass: 'lucide-circle-x', colorClass: 'text-state-danger' },
        ];

        for (const { level, iconClass, colorClass } of cases) {
            notify(`${level} notice`, level);
            const toast = getToast();
            const icon = toast.querySelector('svg');
            expect(icon).not.toBeNull();
            expect(icon?.getAttribute('aria-hidden')).toBe('true');
            expect(icon?.getAttribute('class')).toContain(iconClass);
            expect(icon?.getAttribute('class')).toContain(colorClass);
            expect(toast.className).not.toContain('outline');

            fireEvent.click(getDismiss());
        }
    });

    it('keeps separate live regions mounted and announces every queued notice at its urgency', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        const polite = screen.getByRole('status');
        const urgent = screen.getByRole('alert');
        expect(polite).toBeEmptyDOMElement();
        expect(urgent).toBeEmptyDOMElement();
        expect(polite).toHaveAttribute('aria-live', 'polite');
        expect(urgent).toHaveAttribute('aria-live', 'assertive');
        expect(polite).toHaveAttribute('aria-atomic', 'false');
        expect(urgent).toHaveAttribute('aria-atomic', 'false');
        await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());

        notify('Routine update', 'success');
        const routine = polite.firstElementChild;
        notify('Urgent failure', 'error');
        expect(polite.textContent).toBe('Routine update');
        expect(urgent.textContent).toBe('Urgent failure');
        fireEvent.click(getDismiss());

        expect(screen.getByRole('status')).toBe(polite);
        expect(screen.getByRole('alert')).toBe(urgent);
        expect(urgent).toBeEmptyDOMElement();
        expect(polite.firstElementChild).toBe(routine);
        fireEvent.click(getDismiss());
        expect(polite).toBeEmptyDOMElement();
    });

    it('announces an error as it arrives behind a notice that stays on screen', () => {
        render(<NotificationToast />);
        notify('Export failed', 'error');
        notify('Import failed', 'error');

        expect(getToast()).toHaveTextContent('Export failed');
        expect(Array.from(screen.getByRole('alert').children, (child) => child.textContent)).toEqual([
            'Export failed',
            'Import failed',
        ]);
    });

    it('gives an error the screen from a notice that is not one, which comes back afterwards', () => {
        render(<NotificationToast />);
        notify('Saved', 'info');
        notify('Export failed', 'error');
        expect(getToast()).toHaveTextContent('Export failed');

        fireEvent.click(getDismiss());

        expect(getToast()).toHaveTextContent('Saved');
    });

    it('dismisses a corrupt MIDI error notification when clicking the dismiss button', () => {
        render(<NotificationToast />);
        notify('Failed to import "corrupt.mid" - invalid or corrupt MIDI file', 'error');
        expect(screen.getByRole('alert')).toHaveTextContent(
            'Failed to import "corrupt.mid" - invalid or corrupt MIDI file'
        );

        expect(getToast()).toBeVisible();
        fireEvent.click(getDismiss());

        expect(queryToast()).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    });

    it('should advance to the next notification when dismiss is clicked with multiple in queue', () => {
        render(<NotificationToast />);
        notify('First message', 'info');
        notify('Second message', 'warning');
        expect(getToast()).toHaveTextContent('First message');

        fireEvent.click(getDismiss());

        expect(getToast()).toHaveTextContent('Second message');
    });

    it('says how many notices are waiting behind the current one', () => {
        render(<NotificationToast />);
        notify('Message 1', 'info');
        notify('Message 2', 'warning');
        notify('Message 3', 'error');

        expect(getToast()).toHaveTextContent('Message 3');
        expect(getToast()).toHaveTextContent('2 more notices waiting');

        fireEvent.click(getDismiss());

        expect(getToast()).toHaveTextContent('Message 1');
        expect(getToast()).toHaveTextContent('1 more notice waiting');
    });

    it('keeps an error past 8 seconds and lets a success notice go after them', () => {
        vi.useFakeTimers();
        render(<NotificationToast />);
        notify('Exported', 'success');
        advance(8000);
        expect(queryToast()).not.toBeInTheDocument();

        notify('Export failed', 'error');
        advance(60_000);

        expect(getToast()).toHaveTextContent('Export failed');
    });

    it('keeps a notice with an action until the action succeeded, then lets it go after 8 seconds', async () => {
        vi.useFakeTimers();
        render(<NotificationToast />);
        notify('Too long to detect', 'warning', {
            label: 'Bounce to new track',
            isValid: () => true,
            execute: vi.fn(),
        });
        advance(60_000);

        await act(async () => {
            fireEvent.click(within(getToast()).getByRole('button', { name: 'Bounce to new track' }));
        });
        advance(7999);
        expect(queryToast()).toBeInTheDocument();
        advance(1);

        expect(queryToast()).not.toBeInTheDocument();
    });

    it("runs the current notice's action once and says how it went in place of the key", async () => {
        let finish: (result: boolean) => void = () => {};
        const execute = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    finish = resolve;
                })
        );
        const toast = await showNotice({
            label: 'Bounce to new track',
            isValid: () => true,
            execute,
            successMessage: 'Bounced to a new track.',
        });
        const button = within(toast).getByRole('button', { name: 'Bounce to new track' });

        fireEvent.click(button);
        fireEvent.click(button);
        expect(execute).toHaveBeenCalledOnce();
        expect(button).toHaveAccessibleName('Bounce to new track…');
        expect(button).toHaveAttribute('aria-disabled', 'true');

        await act(async () => {
            finish(true);
        });

        expect(within(toast).queryByRole('button', { name: /Bounce/ })).not.toBeInTheDocument();
        expect(within(toast).getByRole('status')).toHaveTextContent('Bounced to a new track.');
    });

    it('keeps the key beside the feedback when the action is refused, so it can be tried again', async () => {
        const execute = vi.fn().mockResolvedValue(false);
        const toast = await showNotice({ label: 'Bounce to new track', isValid: () => true, execute });

        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });
        expect(within(toast).getByRole('status')).toHaveTextContent('The action was refused.');
        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });

        expect(execute).toHaveBeenCalledTimes(2);
    });

    it('says a stale action from the toast is no longer offered, without running it', async () => {
        const execute = vi.fn().mockResolvedValue(true);
        const toast = await showNotice({
            label: 'Bounce to new track',
            isValid: () => false,
            execute,
            staleMessage: 'The clip has changed.',
        });

        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });

        expect(execute).not.toHaveBeenCalled();
        expect(within(toast).queryByRole('button', { name: /Bounce/ })).not.toBeInTheDocument();
        expect(within(toast).getByRole('status')).toHaveTextContent('The clip has changed.');
    });

    it('runs the newest action of a repeated notice from the toast', async () => {
        const first = vi.fn<() => boolean>(() => true);
        const second = vi.fn<() => boolean>(() => true);
        const toast = await showNotice({ label: 'Bounce to new track', isValid: () => true, execute: first });
        notify('Too long to detect', 'error', { label: 'Bounce to new track', isValid: () => true, execute: second });

        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledOnce();
    });

    it('gives a fresh button when a stale offer is repeated', async () => {
        const toast = await showNotice({ label: 'Bounce to new track', isValid: () => false, execute: () => true });
        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });
        expect(within(toast).queryByRole('button', { name: 'Bounce to new track' })).not.toBeInTheDocument();

        notify('Too long to detect', 'error', {
            label: 'Bounce to new track',
            isValid: () => true,
            execute: () => true,
        });

        expect(within(toast).getByRole('button', { name: 'Bounce to new track' })).toBeEnabled();
    });

    it('shows only the dismiss button for a notice with no action', async () => {
        const toast = await showNotice();

        expect(within(toast).getAllByRole('button')).toEqual([getDismiss()]);
    });

    it('renders primary and secondary action buttons and runs the clicked secondary action', async () => {
        render(<NotificationToast />);
        const retry = vi.fn(() => true);
        const chooseAnother = vi.fn(() => true);
        const downloadCopy = vi.fn(() => true);
        notify(
            'Could not save to folder "Tracks".',
            'error',
            { label: 'Try again', isValid: () => true, execute: retry },
            [
                {
                    label: 'Choose another folder',
                    isValid: () => true,
                    execute: chooseAnother,
                    successMessage: 'Saved to the project folder.',
                },
                { label: 'Download copy', isValid: () => true, execute: downloadCopy },
            ]
        );

        const toast = getToast();
        const primaryButton = within(toast).getByRole('button', { name: 'Try again' });
        const chooseButton = within(toast).getByRole('button', { name: 'Choose another folder' });
        const downloadButton = within(toast).getByRole('button', { name: 'Download copy' });

        expect(primaryButton).toHaveAttribute('data-variant', 'default');
        expect(chooseButton).toHaveAttribute('data-variant', 'ghost');
        expect(downloadButton).toHaveAttribute('data-variant', 'ghost');

        await act(async () => {
            fireEvent.click(chooseButton);
        });

        expect(chooseAnother).toHaveBeenCalledOnce();
        expect(retry).not.toHaveBeenCalled();
        expect(downloadCopy).not.toHaveBeenCalled();
        expect(within(toast).getByRole('status')).toHaveTextContent('Saved to the project folder.');
        expect(within(toast).queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    });

    it('shows the running indicator only on the active secondary action while disabling all action buttons', async () => {
        let finish: (result: boolean) => void = () => {};
        const primaryExecute = vi.fn(() => true);
        const secondaryExecute = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    finish = resolve;
                })
        );
        render(<NotificationToast />);
        notify(
            'Saved in the browser.',
            'warning',
            { label: 'Choose folder', isValid: () => true, execute: primaryExecute },
            [{ label: 'Download copy', isValid: () => true, execute: secondaryExecute, successMessage: 'Downloaded.' }]
        );

        const toast = getToast();
        const primaryButton = within(toast).getByRole('button', { name: 'Choose folder' });
        const secondaryButton = within(toast).getByRole('button', { name: 'Download copy' });

        fireEvent.click(secondaryButton);
        fireEvent.click(primaryButton);

        expect(secondaryExecute).toHaveBeenCalledOnce();
        expect(primaryExecute).not.toHaveBeenCalled();
        expect(secondaryButton).toHaveAccessibleName('Download copy…');
        expect(secondaryButton).toHaveAttribute('aria-disabled', 'true');
        expect(primaryButton).toHaveAccessibleName('Choose folder');
        expect(primaryButton).toHaveAttribute('aria-disabled', 'true');

        await act(async () => {
            finish(true);
        });

        expect(within(toast).getByRole('status')).toHaveTextContent('Downloaded.');
    });

    it('does not requeue a superseded notice when its refused action emits a replacement with the same message and level', async () => {
        const replacementAction = { label: 'Replacement', isValid: () => true, execute: vi.fn(() => true) };
        const toast = await showNotice({
            label: 'Try again',
            isValid: () => true,
            execute: () => {
                notify('Too long to detect', 'error', replacementAction);
                return false;
            },
        });

        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Try again' }));
        });

        expect(within(getToast()).getByRole('button', { name: 'Replacement' })).toBeInTheDocument();
        expect(getToast()).not.toHaveTextContent('1 more notice waiting');

        fireEvent.click(getDismiss());
        expect(queryToast()).not.toBeInTheDocument();
    });
});

describe('NotificationToast over a modal dialog', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const settle = async (): Promise<void> => {
        await act(async () => {});
    };

    const press = async (element: HTMLElement): Promise<void> => {
        await act(async () => {
            fireEvent.pointerDown(element);
            fireEvent.click(element);
        });
        act(() => {
            vi.runOnlyPendingTimers();
        });
        await settle();
    };

    it('holds an info notice while a dialog is open, shows an error over it, and shows the info afterwards', async () => {
        const view = render(<ToastBesideDialog dialogOpen />);
        await settle();

        notify('Project saved', 'info');
        expect(queryToast()).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '1 new notice', hidden: true })).toBeInTheDocument();
        const spoken = screen.getByRole('status').firstElementChild;
        expect(spoken).toHaveTextContent('Project saved');

        notify('Export failed', 'error');
        expect(getToast()).toHaveTextContent('Export failed');
        expect(getToast()).toHaveTextContent('1 more notice waiting');
        expect(screen.getByRole('alert')).toHaveTextContent('Export failed');

        fireEvent.click(getDismiss());
        advance(60_000);
        expect(queryToast()).not.toBeInTheDocument();

        view.rerender(<ToastBesideDialog dialogOpen={false} />);
        await settle();

        expect(getToast()).toHaveTextContent('Project saved');
        // The same node as before the dialog closed, so it is not read a second time.
        expect(screen.getByRole('status').firstElementChild).toBe(spoken);
    });

    it('keeps the warning shown over a dialog on screen once it closes, through a repeat of it', async () => {
        const action = { label: 'Bounce', isValid: () => true, execute: () => true };
        const view = render(<ToastBesideDialog dialogOpen />);
        await settle();
        notify('Project saved', 'info');
        notify('Take is long', 'warning', action);

        view.rerender(<ToastBesideDialog dialogOpen={false} />);
        await settle();
        expect(getToast()).toHaveTextContent('Take is long');
        notify('Take is long', 'warning', action);

        expect(getToast()).toHaveTextContent('Take is long');
    });

    it('dismisses an error over an open dialog without closing the dialog', async () => {
        const onDialogOpenChange = vi.fn();
        render(<ToastBesideDialog dialogOpen onDialogOpenChange={onDialogOpenChange} />);
        // The dialog starts to watch for outside presses one task after it opens.
        act(() => {
            vi.runOnlyPendingTimers();
        });
        await settle();
        notify('Export failed', 'error');

        await press(getDismiss());

        expect(queryToast()).not.toBeInTheDocument();
        expect(onDialogOpenChange).not.toHaveBeenCalled();
        // The same press anywhere else outside the dialog does close it.
        await press(document.body);
        expect(onDialogOpenChange).toHaveBeenCalledWith(false);
    });
});

/** A modal built by hand, which the shared dialog knows nothing of. */
const HandBuiltModal = ({ open }: { open: boolean }) => {
    useModalSurface(open);
    return null;
};

const ToastBesideModal = ({ modalOpen }: { modalOpen: boolean }) => (
    <>
        <NotificationToast />
        <HandBuiltModal open={modalOpen} />
    </>
);

describe('NotificationToast beside a hand-built modal', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('holds an info notice while the modal is open, shows an error, and shows the info afterwards', () => {
        const view = render(<ToastBesideModal modalOpen />);

        notify('Project saved', 'info');
        expect(queryToast()).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Project saved');

        notify('Export failed', 'error');
        expect(getToast()).toHaveTextContent('Export failed');
        expect(getToast()).toHaveTextContent('1 more notice waiting');

        fireEvent.click(getDismiss());
        advance(60_000);
        expect(queryToast()).not.toBeInTheDocument();

        view.rerender(<ToastBesideModal modalOpen={false} />);

        expect(getToast()).toHaveTextContent('Project saved');
    });

    it('withholds an info card already up when the modal opens, without letting it expire', () => {
        const view = render(<ToastBesideModal modalOpen={false} />);
        notify('Project saved', 'info');
        expect(getToast()).toHaveTextContent('Project saved');

        view.rerender(<ToastBesideModal modalOpen />);
        expect(queryToast()).not.toBeInTheDocument();
        advance(60_000);

        view.rerender(<ToastBesideModal modalOpen={false} />);
        expect(getToast()).toHaveTextContent('Project saved');
    });

    it('keeps the card on the layer and in the place it has with no dialog open', () => {
        render(<ToastBesideModal modalOpen />);

        notify('Export failed', 'error');

        expect(getToast()).toHaveClass(
            'z-[10000]',
            'min-[680px]:[body:has([data-bottom-right-window])_&]:right-[338px]'
        );
        expect(getToast()).not.toHaveClass('z-[10001]');
    });
});
