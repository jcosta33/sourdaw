import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotificationAction, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

const notifyHandlerRef: { current: null | ((payload: NotifyPayload) => void) } = { current: null };

async function showNotice(action?: NotificationAction): Promise<HTMLElement> {
    notifyHandlerRef.current = null;
    render(<NotificationToast />);
    await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());
    act(() => {
        notifyHandlerRef.current!({ message: 'Too long to detect', level: 'error', action });
    });
    return screen.getByTestId('notification-toast');
}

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

    it('should show a toast bottom-center above the status bar with inert pass-through when ui.notify fires', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => {
            expect(notifyHandlerRef.current).not.toBeNull();
        });
        act(() => {
            notifyHandlerRef.current!({ message: 'Hello', level: 'warning' });
        });
        const alert = screen.getByText('Hello', { selector: 'p' }).closest('div[class*=fixed]')!;
        expect(screen.getByRole('status')).toHaveTextContent('Hello');
        expect(alert.className).toContain('bottom-16');
        expect(alert.className).toContain('left-1/2');
        expect(alert.className).toContain('-translate-x-1/2');
        expect(alert.className).not.toContain('top-14');
        expect(alert.className).not.toContain('right-4');
        expect(alert.className).toContain('pointer-events-none');
        expect(alert.className).toContain('z-[10000]');

        const dismissButton = screen.getByRole('button', { name: 'Dismiss notification' });
        expect(dismissButton.className).toContain('pointer-events-auto');
    });

    it('tints the edge of an error or warning toast with its state colour, and leaves an info toast untinted', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());

        act(() => {
            notifyHandlerRef.current!({ message: 'Routine note', level: 'info' });
        });
        expect(screen.getByTestId('notification-toast').className).not.toContain(
            'outline-[var(--color-state-danger)]/40'
        );
        expect(screen.getByTestId('notification-toast').className).not.toContain(
            'outline-[var(--color-state-warning)]/40'
        );

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
            notifyHandlerRef.current!({ message: 'Disk nearly full', level: 'warning' });
        });
        expect(screen.getByTestId('notification-toast').className).toContain('outline-[var(--color-state-warning)]/40');

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
            notifyHandlerRef.current!({ message: 'Export failed', level: 'error' });
        });
        expect(screen.getByTestId('notification-toast').className).toContain('outline-[var(--color-state-danger)]/40');
    });

    it('renders the matching decorative icon and colour for each notification level', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());

        const cases: Array<{ level: NotifyPayload['level']; iconClass: string; colorClass: string }> = [
            { level: 'info', iconClass: 'lucide-info', colorClass: 'text-[var(--color-accent-cyan)]' },
            { level: 'success', iconClass: 'lucide-circle-check', colorClass: 'text-[var(--color-state-success)]' },
            { level: 'warning', iconClass: 'lucide-triangle-alert', colorClass: 'text-[var(--color-state-warning)]' },
            { level: 'error', iconClass: 'lucide-circle-alert', colorClass: 'text-[var(--color-state-danger)]' },
        ];

        for (const { level, iconClass, colorClass } of cases) {
            act(() => {
                notifyHandlerRef.current!({ message: `${level} notice`, level });
            });
            const toast = screen.getByTestId('notification-toast');
            const icon = toast.querySelector('svg');
            expect(icon).not.toBeNull();
            expect(icon?.getAttribute('aria-hidden')).toBe('true');
            expect(icon?.getAttribute('class')).toContain(iconClass);
            expect(icon?.getAttribute('class')).toContain(colorClass);

            act(() => {
                fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
            });
        }
    });

    it('keeps separate live regions mounted and announces only the current message at its urgency', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        const polite = screen.getByRole('status');
        const urgent = screen.getByRole('alert');
        expect(polite).toBeEmptyDOMElement();
        expect(urgent).toBeEmptyDOMElement();
        await waitFor(() => expect(notifyHandlerRef.current).not.toBeNull());

        act(() => {
            notifyHandlerRef.current!({ message: 'Routine update', level: 'success' });
            notifyHandlerRef.current!({ message: 'Urgent failure', level: 'error' });
        });
        expect(polite).toHaveTextContent('Routine update');
        expect(polite.textContent).toBe('Routine update');
        expect(urgent).toBeEmptyDOMElement();
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
        expect(screen.getByRole('status')).toBe(polite);
        expect(screen.getByRole('alert')).toBe(urgent);
        expect(polite).toBeEmptyDOMElement();
        expect(urgent.textContent).toBe('Urgent failure');
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
        expect(urgent).toBeEmptyDOMElement();
    });

    it('dismisses a corrupt MIDI error notification when clicking the dismiss button', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => {
            expect(notifyHandlerRef.current).not.toBeNull();
        });
        act(() => {
            notifyHandlerRef.current!({
                message: 'Failed to import "corrupt.mid" - invalid or corrupt MIDI file',
                level: 'error',
            });
        });
        expect(screen.getByRole('alert')).toHaveTextContent(
            'Failed to import "corrupt.mid" - invalid or corrupt MIDI file'
        );

        expect(screen.getByTestId('notification-toast')).toBeVisible();
        const dismissButton = screen.getByRole('button', { name: 'Dismiss notification' });
        act(() => {
            fireEvent.click(dismissButton);
        });

        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toBeEmptyDOMElement();
    });

    it('should advance to the next notification when dismiss is clicked with multiple in queue', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => {
            expect(notifyHandlerRef.current).not.toBeNull();
        });
        act(() => {
            notifyHandlerRef.current!({ message: 'First message', level: 'info' });
            notifyHandlerRef.current!({ message: 'Second message', level: 'error' });
        });
        expect(screen.getByRole('status')).toHaveTextContent('First message');

        const dismissButton = screen.getByRole('button', { name: 'Dismiss notification' });
        act(() => {
            fireEvent.click(dismissButton);
        });

        expect(screen.getByRole('alert')).toHaveTextContent('Second message');
    });

    it('should display the +N more indicator when multiple notifications are queued', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => {
            expect(notifyHandlerRef.current).not.toBeNull();
        });
        act(() => {
            notifyHandlerRef.current!({ message: 'Message 1', level: 'info' });
            notifyHandlerRef.current!({ message: 'Message 2', level: 'warning' });
            notifyHandlerRef.current!({ message: 'Message 3', level: 'error' });
        });
        expect(screen.getByRole('status')).toHaveTextContent('Message 1');
        expect(screen.getByText('+2 more')).toBeInTheDocument();
    });

    it("runs the current notice's action from the toast and says how it went", async () => {
        const execute = vi.fn().mockResolvedValue(true);
        const toast = await showNotice({
            label: 'Bounce to new track',
            isValid: () => true,
            execute,
            successMessage: 'Bounced to a new track.',
        });
        const button = within(toast).getByRole('button', { name: 'Bounce to new track' });
        expect(button.className).toContain('pointer-events-auto');

        await act(async () => {
            fireEvent.click(button);
        });
        fireEvent.click(button);

        expect(execute).toHaveBeenCalledOnce();
        expect(within(toast).getByRole('status')).toHaveTextContent('Bounced to a new track.');
    });

    it('keeps the progress words readable while the action runs', async () => {
        const toast = await showNotice({
            label: 'Bounce to new track',
            isValid: () => true,
            execute: () => new Promise<never>(() => undefined),
        });

        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Bounce to new track' }));
        });

        expect(within(toast).getByText('Bounce to new track…')).toHaveClass('text-text-secondary!');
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
        expect(within(toast).getByRole('status')).toHaveTextContent('The clip has changed.');
    });

    it('runs the newest action of a repeated notice from the toast', async () => {
        const first = vi.fn<() => boolean>(() => true);
        const second = vi.fn<() => boolean>(() => true);
        const toast = await showNotice({ label: 'Bounce to new track', isValid: () => true, execute: first });
        act(() => {
            notifyHandlerRef.current!({
                message: 'Too long to detect',
                level: 'error',
                action: { label: 'Bounce to new track', isValid: () => true, execute: second },
            });
        });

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
        expect(within(toast).getByRole('button', { name: 'Bounce to new track' })).toBeDisabled();

        act(() => {
            notifyHandlerRef.current!({
                message: 'Too long to detect',
                level: 'error',
                action: { label: 'Bounce to new track', isValid: () => true, execute: () => true },
            });
        });

        expect(within(toast).getByRole('button', { name: 'Bounce to new track' })).toBeEnabled();
    });

    it('shows only the dismiss button for a notice with no action', async () => {
        const toast = await showNotice();

        expect(within(toast).getAllByRole('button')).toEqual([
            within(toast).getByRole('button', { name: 'Dismiss notification' }),
        ]);
    });

    it('filters retained notifications by severity and clears unread count when opened', async () => {
        notifyHandlerRef.current = null;
        render(<NotificationToast />);
        await waitFor(() => {
            expect(notifyHandlerRef.current).not.toBeNull();
        });
        act(() => {
            notifyHandlerRef.current!({ message: 'First message', level: 'info' });
            notifyHandlerRef.current!({ message: 'Second message', level: 'error' });
        });

        fireEvent.click(screen.getByRole('button', { name: /Notification history/ }));
        expect(screen.getByRole('button', { name: 'Notification history' })).toBeInTheDocument();
        fireEvent.change(screen.getByRole('combobox', { name: 'Filter notifications by severity' }), {
            target: { value: 'error' },
        });

        expect(screen.getByRole('listitem', { name: /Second message/ })).toBeInTheDocument();
        expect(screen.queryByRole('listitem', { name: /First message/ })).not.toBeInTheDocument();
    });

    it('names the severity select as the control of its label', async () => {
        await showNotice();
        fireEvent.click(screen.getByRole('button', { name: /Notification history/ }));

        const select = screen.getByRole('combobox', { name: 'Filter notifications by severity' });
        expect(select.id).not.toBe('');
        expect(screen.getByText('Severity')).toHaveAttribute('for', select.id);
    });
});
