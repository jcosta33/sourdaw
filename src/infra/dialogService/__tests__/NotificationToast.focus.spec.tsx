import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotificationAction, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

const notifyHandlerRef: { current: null | ((payload: NotifyPayload) => void) } = { current: null };

function notify(message: string, level: NotifyPayload['level'], action?: NotificationAction): void {
    act(() => {
        notifyHandlerRef.current!({ message, level, action });
    });
}

const queryToast = (): HTMLElement | null => screen.queryByTestId('notification-toast');

const getToast = (): HTMLElement => screen.getByTestId('notification-toast');

const getDismiss = (): HTMLElement => within(getToast()).getByRole('button', { name: 'Dismiss notification' });

const transport = (): HTMLElement => screen.getByRole('button', { name: 'Transport' });

const advance = (milliseconds: number): void => {
    act(() => {
        vi.advanceTimersByTime(milliseconds);
    });
};

const focus = (element: HTMLElement): void => {
    act(() => {
        element.focus();
    });
};

const ToastBesideButton = () => (
    <>
        <button type="button">Transport</button>
        <NotificationToast />
    </>
);

const ToastBesideWorkspace = () => (
    <>
        <button type="button">Transport</button>
        <main data-focus-landmark="" tabIndex={-1} />
        <NotificationToast />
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

beforeEach(() => {
    injectDependencies(onNotification, { eventBus: mockEventBus });
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('NotificationToast keyboard and pointer focus', () => {
    it('takes no focus on arrival, and a pointer press anywhere in it moves none', () => {
        render(<ToastBesideButton />);
        focus(transport());

        notify('Too long to detect', 'error', { label: 'Bounce', isValid: () => true, execute: () => true });

        expect(transport()).toHaveFocus();
        expect(fireEvent.mouseDown(getDismiss())).toBe(false);
        expect(fireEvent.mouseDown(within(getToast()).getByRole('button', { name: 'Bounce' }))).toBe(false);
        expect(fireEvent.mouseDown(within(getToast()).getByText('Too long to detect'))).toBe(false);
        expect(fireEvent.mouseDown(getToast())).toBe(false);
    });

    it('holds its 8 seconds and its way back while the window is away', () => {
        render(<ToastBesideButton />);
        notify('Saved', 'success');
        focus(transport());
        focus(getDismiss());

        // A window switch blurs with nowhere to go and leaves the focused element focused.
        fireEvent.focusOut(getDismiss());
        advance(60_000);
        fireEvent.click(getDismiss());

        expect(transport()).toHaveFocus();
    });

    it('puts focus on the workspace when the way back cannot take it', () => {
        render(<ToastBesideWorkspace />);
        notify('Export failed', 'error');
        focus(transport());
        focus(getDismiss());
        transport().setAttribute('disabled', '');

        fireEvent.click(getDismiss());

        expect(screen.getByRole('main')).toHaveFocus();
    });

    it('moves no focus when the last notice is dismissed by pointer', () => {
        render(<ToastBesideWorkspace />);
        notify('Export failed', 'error');
        focus(transport());

        fireEvent.click(getDismiss());

        expect(transport()).toHaveFocus();
    });

    it('keeps an error waiting while it holds focus, and shows it once focus leaves', () => {
        render(<ToastBesideButton />);
        notify('Take is long', 'warning');
        focus(getDismiss());

        notify('Export failed', 'error');
        expect(getToast()).toHaveTextContent('Take is long');
        focus(transport());

        expect(getToast()).toHaveTextContent('Export failed');
    });

    it('keeps focus on the action key when the same offer is repeated', () => {
        const action = { label: 'Bounce', isValid: () => true, execute: () => true };
        render(<ToastBesideButton />);
        notify('Too long to detect', 'warning', action);
        const key = within(getToast()).getByRole('button', { name: 'Bounce' });
        focus(key);

        notify('Too long to detect', 'warning', action);

        expect(key).toHaveFocus();
    });

    it('stops the 8 seconds while it holds focus and starts them again when focus leaves', () => {
        render(<ToastBesideButton />);
        notify('Saved', 'success');
        focus(transport());
        focus(getDismiss());

        advance(60_000);
        expect(queryToast()).toBeInTheDocument();
        focus(transport());
        advance(8000);

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('returns focus to where it was when the last notice is dismissed from inside', () => {
        render(<ToastBesideButton />);
        notify('Export failed', 'error');
        focus(transport());
        focus(getDismiss());

        fireEvent.click(getDismiss());

        expect(queryToast()).not.toBeInTheDocument();
        expect(transport()).toHaveFocus();
    });

    it('keeps focus on the dismiss button of the notice that follows', () => {
        render(<ToastBesideButton />);
        notify('Export failed', 'error');
        notify('Import failed', 'error');
        focus(getDismiss());

        fireEvent.click(getDismiss());

        expect(getToast()).toHaveTextContent('Import failed');
        expect(getDismiss()).toHaveFocus();
    });

    it('still expires later notices after a focused toast is removed', () => {
        render(<ToastBesideButton />);
        notify('Export failed', 'error');
        focus(getDismiss());
        fireEvent.click(getDismiss());

        notify('Saved', 'success');
        advance(8000);

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('moves focus to the dismiss button when the focused action key goes away', async () => {
        render(<ToastBesideButton />);
        notify('Too long to detect', 'warning', { label: 'Bounce', isValid: () => true, execute: () => true });
        const key = within(getToast()).getByRole('button', { name: 'Bounce' });
        focus(key);

        await act(async () => {
            fireEvent.click(key);
        });

        expect(key).not.toBeInTheDocument();
        expect(getDismiss()).toHaveFocus();
    });
});

describe('NotificationToast under the pointer', () => {
    it('keeps the shown notice while the pointer is over it, and gives an error the screen after', () => {
        render(<ToastBesideButton />);
        notify('Saved', 'success');
        fireEvent.pointerEnter(getToast());

        notify('Export failed', 'error');
        advance(60_000);
        expect(getToast()).toHaveTextContent('Saved');
        fireEvent.pointerLeave(getToast());

        expect(getToast()).toHaveTextContent('Export failed');
    });

    it('stops the 8 seconds while the pointer is over it and starts them again when it leaves', () => {
        render(<ToastBesideButton />);
        notify('Saved', 'success');
        fireEvent.pointerEnter(getToast());

        advance(60_000);
        expect(queryToast()).toBeInTheDocument();
        fireEvent.pointerLeave(getToast());
        advance(8000);

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('keeps the hold of the focus when the pointer leaves, and that of the pointer when focus does', () => {
        render(<ToastBesideButton />);
        notify('Saved', 'success');
        focus(transport());
        focus(getDismiss());

        fireEvent.pointerEnter(getToast());
        fireEvent.pointerLeave(getToast());
        advance(60_000);
        expect(queryToast()).toBeInTheDocument();

        fireEvent.pointerEnter(getToast());
        focus(transport());
        advance(60_000);
        expect(queryToast()).toBeInTheDocument();

        fireEvent.pointerLeave(getToast());
        advance(8000);
        expect(queryToast()).not.toBeInTheDocument();
    });

    it('lets go of the pointer hold when the toast is dismissed', () => {
        render(<ToastBesideButton />);
        notify('Export failed', 'error');
        fireEvent.pointerEnter(getToast());
        fireEvent.click(getDismiss());

        notify('Saved', 'success');
        advance(8000);

        expect(queryToast()).not.toBeInTheDocument();
    });
});
