import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type NotificationAction, type NotifyPayload } from '#/utils/Notification/notificationEventBus';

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

function notify(message: string, level: NotifyPayload['level'], action?: NotificationAction): void {
    act(() => {
        notifyHandlerRef.current!({ message, level, action });
    });
}

const ToastAndHistory = ({ historyMounted = true }: { historyMounted?: boolean }) => (
    <>
        <NotificationToast />
        {historyMounted ? (
            <NotificationHistory renderTrigger={(label) => <button type="button">{label}</button>} />
        ) : null}
    </>
);

const trigger = (): HTMLElement => screen.getByRole('button', { name: /^(Notices|\d+ new notices?)$/ });

const openHistory = (): HTMLElement => {
    fireEvent.click(trigger());
    return screen.getByRole('dialog', { name: 'Notices' });
};

const closeHistory = (): void => {
    fireEvent.click(screen.getByRole('button', { name: 'Close notices' }));
};

const chooseFilter = (level: string): void => {
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter notifications by severity' }), {
        target: { value: level },
    });
};

const queryToast = (): HTMLElement | null => screen.queryByTestId('notification-toast');

const getToast = (): HTMLElement => screen.getByTestId('notification-toast');

/** One burst, told before anything renders, that pushes every earlier notice out of the history. */
const fillHistory = (): void => {
    act(() => {
        for (let index = 0; index < 55; index++) {
            notifyHandlerRef.current!({ message: `notification-${index}`, level: 'info' });
        }
    });
};

/** What the urgent live region holds, which is what a screen reader has been given to say. */
const spokenUrgently = (container: HTMLElement): string[] =>
    Array.from(container.querySelectorAll('[role="alert"][aria-live] > span'), (node) => node.textContent ?? '');

describe('NotificationToast beside the open history', () => {
    beforeEach(() => {
        injectDependencies(onNotification, { eventBus: mockEventBus });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('takes the card of a listed notice away, and does not bring it back when the list closes', () => {
        render(<ToastAndHistory />);
        notify('Export failed', 'error');

        const dialog = openHistory();

        expect(queryToast()).not.toBeInTheDocument();
        expect(within(dialog).getByRole('listitem', { name: 'error: Export failed' })).toBeInTheDocument();
        closeHistory();
        expect(queryToast()).not.toBeInTheDocument();
        expect(trigger()).toHaveAccessibleName('Notices');
    });

    it('lets a screen reader hear a notice that arrives in the open list, and counts it read afterwards', () => {
        const view = render(<ToastAndHistory />);
        notify('Saved', 'info');
        const dialog = openHistory();

        notify('Export failed', 'error');

        expect(queryToast()).not.toBeInTheDocument();
        expect(within(dialog).getByRole('listitem', { name: 'error: Export failed' })).toBeInTheDocument();
        expect(spokenUrgently(view.container)).toEqual(['Export failed']);
        closeHistory();
        expect(queryToast()).not.toBeInTheDocument();
        expect(spokenUrgently(view.container)).toEqual([]);
        expect(trigger()).toHaveAccessibleName('Notices');
    });

    it('counts as new, while the list is open, only the notices the filter leaves out of it', () => {
        render(<ToastAndHistory />);
        notify('Saved', 'info');
        openHistory();

        notify('Export failed', 'error');
        expect(trigger()).toHaveAccessibleName('Notices');
        chooseFilter('info');
        notify('Import failed', 'error');
        notify('Project saved', 'info');

        expect(trigger()).toHaveAccessibleName('1 new notice');
    });

    it('keeps the card of a notice the filter hides, counting no listed notice as waiting', () => {
        render(<ToastAndHistory />);
        notify('First failure', 'error');
        openHistory();

        chooseFilter('info');
        notify('Saved', 'info');
        notify('Second failure', 'error');
        notify('Third failure', 'error');

        expect(getToast()).toHaveTextContent('Second failure');
        expect(getToast()).toHaveTextContent('1 more notice waiting');
    });

    it('does not bring a card back when the filter moves away from its notice', () => {
        render(<ToastAndHistory />);
        notify('Export failed', 'error');
        openHistory();

        chooseFilter('info');

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('takes the card of a notice away once the filter lists it', () => {
        render(<ToastAndHistory />);
        notify('Saved', 'info');
        openHistory();
        chooseFilter('info');
        notify('Export failed', 'error');
        expect(getToast()).toHaveTextContent('Export failed');

        chooseFilter('error');

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('keeps the action of a listed notice in the list once it has been closed and opened again', async () => {
        const execute = vi.fn().mockResolvedValue(true);
        render(<ToastAndHistory />);
        notify('Too long to detect', 'warning', { label: 'Bounce', isValid: () => true, execute });
        openHistory();
        closeHistory();
        const dialog = openHistory();

        await act(async () => {
            fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));
        });

        expect(execute).toHaveBeenCalledOnce();
    });

    it.each([
        {
            outcome: 'is refused',
            settle: (result: PromiseWithResolvers<boolean>) => result.resolve(false),
            feedback: 'The action was refused.',
        },
        {
            outcome: 'fails',
            settle: (result: PromiseWithResolvers<boolean>) => result.reject(new Error('no disk space')),
            feedback: 'The action failed. Try again.',
        },
    ])('brings a notice back when its action $outcome after the list closed', async ({ settle, feedback }) => {
        const result = Promise.withResolvers<boolean>();
        render(<ToastAndHistory />);
        notify('Too long to detect', 'warning', {
            label: 'Bounce',
            isValid: () => true,
            execute: () => result.promise,
        });
        const dialog = openHistory();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));
        closeHistory();
        expect(queryToast()).not.toBeInTheDocument();

        await act(async () => {
            settle(result);
        });

        expect(within(getToast()).getByRole('status')).toHaveTextContent(feedback);
        expect(trigger()).toHaveAccessibleName('1 new notice');
    });

    it('leaves a notice gone when its action succeeds after the list closed', async () => {
        const result = Promise.withResolvers<boolean>();
        render(<ToastAndHistory />);
        notify('Too long to detect', 'warning', {
            label: 'Bounce',
            isValid: () => true,
            execute: () => result.promise,
        });
        const dialog = openHistory();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));
        closeHistory();

        await act(async () => {
            result.resolve(true);
        });

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('does not bring a listed notice back when the history goes away while open', () => {
        const view = render(<ToastAndHistory />);
        notify('Export failed', 'error');
        openHistory();

        view.rerender(<ToastAndHistory historyMounted={false} />);
        expect(queryToast()).not.toBeInTheDocument();
        notify('Import failed', 'error');

        expect(getToast()).toHaveTextContent('Import failed');
        expect(getToast()).not.toHaveTextContent('waiting');
    });

    it('does not bring back a listed notice that expires, once the history limit has dropped it', () => {
        render(<ToastAndHistory />);
        notify('Saved', 'info');
        openHistory();

        fillHistory();
        closeHistory();

        expect(queryToast()).not.toBeInTheDocument();
    });

    it('gives an error its card when the history limit drops it from the open list', () => {
        render(<ToastAndHistory />);
        notify('Export failed', 'error');
        const dialog = openHistory();

        fillHistory();

        expect(within(dialog).queryByRole('listitem', { name: 'error: Export failed' })).not.toBeInTheDocument();
        expect(getToast()).toHaveTextContent('Export failed');
        closeHistory();
        expect(getToast()).toHaveTextContent('Export failed');
    });
});
