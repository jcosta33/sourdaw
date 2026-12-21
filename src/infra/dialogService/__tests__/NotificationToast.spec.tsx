import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

const notifyHandlerRef: {
    current: null | ((payload: { message: string; level: 'warning' | 'error' | 'info' | 'success' }) => void);
} = { current: null };

const mockEventBus = {
    on: (
        event: string,
        handler: (payload: { message: string; level: 'warning' | 'error' | 'info' | 'success' }) => void
    ) => {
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
});
