import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import { NotificationHistory } from '../NotificationHistory';
import { NotificationToast } from '../NotificationToast';
import { onNotification } from '../onNotification';

const notifyHandlerRef: { current: null | ((payload: NotifyPayload) => void) } = { current: null };

const mockEventBus = {
    on: (event: string, handler: (payload: NotifyPayload) => void) => {
        if (event === 'ui.notify') {
            notifyHandlerRef.current = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

function notify(message: string, level: NotifyPayload['level']): void {
    act(() => {
        notifyHandlerRef.current!({ message, level });
    });
}

const renderHistory = () =>
    render(
        <>
            <button type="button">Transport</button>
            <NotificationToast />
            <NotificationHistory renderTrigger={(label) => <button type="button">{label}</button>} />
        </>
    );

const trigger = (): HTMLElement => screen.getByRole('button', { name: /^(Notices|\d+ new notices?)$/ });

const openHistory = (): HTMLElement => {
    fireEvent.click(trigger());
    return screen.getByRole('dialog', { name: 'Notices' });
};

const filter = (): HTMLElement => screen.getByRole('combobox', { name: 'Filter notifications by severity' });

const chooseFilter = (level: string): void => {
    fireEvent.change(filter(), { target: { value: level } });
};

const dismissOf = (message: string): HTMLElement => screen.getByRole('button', { name: `Dismiss ${message}` });

describe('NotificationHistory', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('has no trigger until there has been a notice', () => {
        renderHistory();
        expect(screen.queryByRole('button', { name: /notice/i })).not.toBeInTheDocument();

        notify('First message', 'info');

        expect(trigger()).toHaveAccessibleName('1 new notice');
    });

    it('counts the unread notices, and marks them read when opened', () => {
        renderHistory();
        notify('First message', 'info');
        notify('Second message', 'error');
        expect(trigger()).toHaveAccessibleName('2 new notices');

        openHistory();

        expect(trigger()).toHaveAccessibleName('Notices');
        expect(filter()).toHaveFocus();
    });

    it('filters retained notifications by severity', () => {
        renderHistory();
        notify('First message', 'info');
        notify('Second message', 'error');
        const dialog = openHistory();

        chooseFilter('error');

        expect(within(dialog).getByRole('listitem', { name: 'error: Second message' })).toHaveTextContent(/Error, \d/);
        expect(within(dialog).queryByRole('listitem', { name: /First message/ })).not.toBeInTheDocument();
    });

    it('says which level has no notices', () => {
        renderHistory();
        notify('First message', 'info');
        const dialog = openHistory();

        chooseFilter('warning');
        expect(dialog).toHaveTextContent('No warning notifications in this session.');
        chooseFilter('all');
        fireEvent.click(dismissOf('First message'));

        expect(dialog).toHaveTextContent('No notifications in this session.');
    });

    it('moves focus to the next entry, then the previous one, then the filter as entries are dismissed', () => {
        renderHistory();
        notify('Oldest', 'info');
        notify('Middle', 'info');
        notify('Newest', 'info');
        openHistory();

        fireEvent.click(dismissOf('Middle'));
        expect(dismissOf('Oldest')).toHaveFocus();

        fireEvent.click(dismissOf('Oldest'));
        expect(dismissOf('Newest')).toHaveFocus();

        fireEvent.click(dismissOf('Newest'));
        expect(filter()).toHaveFocus();
    });

    it('keeps its trigger once emptied, and gives it the focus back', async () => {
        renderHistory();
        notify('First message', 'info');
        openHistory();
        fireEvent.click(dismissOf('First message'));

        fireEvent.click(screen.getByRole('button', { name: 'Close notices' }));

        await waitFor(() => expect(trigger()).toHaveFocus());
        expect(trigger()).toHaveAccessibleName('Notices');
    });

    it('moves a repeated error to the top and keeps the focus on its entry', () => {
        vi.useFakeTimers();
        renderHistory();
        notify('Export failed', 'error');
        notify('Saved', 'info');
        const dialog = openHistory();
        const dismiss = dismissOf('Export failed');
        act(() => {
            dismiss.focus();
        });

        act(() => {
            vi.advanceTimersByTime(8000);
        });
        notify('Export failed', 'error');

        expect(within(dialog).getAllByRole('listitem')[0]).toHaveAccessibleName('error: Export failed');
        expect(dismissOf('Export failed')).toBe(dismiss);
        expect(dismiss).toHaveFocus();
    });

    it('returns focus to its trigger when closed', async () => {
        renderHistory();
        notify('First message', 'info');
        openHistory();

        fireEvent.click(screen.getByRole('button', { name: 'Close notices' }));

        await waitFor(() => expect(trigger()).toHaveFocus());
        expect(screen.queryByRole('dialog', { name: 'Notices' })).not.toBeInTheDocument();
    });

    it('stays open while the toast is used, and closes when focus goes elsewhere', () => {
        renderHistory();
        notify('First message', 'info');
        const dialog = openHistory();
        expect(dialog).toHaveAttribute('data-bottom-right-window');
        // Only a notice the list leaves out still has a toast beside it.
        chooseFilter('info');
        notify('Export failed', 'error');

        act(() => {
            screen.getByRole('button', { name: 'Dismiss notification' }).focus();
        });
        expect(screen.getByRole('dialog', { name: 'Notices' })).toBe(dialog);

        act(() => {
            screen.getByRole('button', { name: 'Transport' }).focus();
        });
        expect(screen.queryByRole('dialog', { name: 'Notices' })).not.toBeInTheDocument();
    });
});
