import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
    countUnread,
    dismissNotification,
    EMPTY_NOTIFICATION_STATE,
    markAllNotificationsRead,
    notificationStore,
    runNotificationAction,
} from '../notificationStore';
import { onNotification } from '../onNotification';
import { useNotificationQueue } from '../useNotificationQueue';

vi.mock('../onNotification', () => ({
    onNotification: vi.fn(),
}));

type NotifyPayload = {
    message: string;
    level: 'warning' | 'error' | 'info' | 'success';
    action?: {
        label: string;
        isValid: () => boolean;
        execute: () => boolean | void | Promise<boolean | void>;
    };
};

let emit: ((payload: NotifyPayload) => void) | null = null;

const readHistory = () => (notificationStore.value ?? EMPTY_NOTIFICATION_STATE).history;

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    emit = null;
    vi.mocked(onNotification).mockImplementation((handler: (p: NotifyPayload) => void) => {
        emit = handler;
        return () => {
            emit = null;
        };
    });
});

afterEach(() => {
    vi.useRealTimers();
});

describe('useNotificationQueue — head auto-dismiss is not starved by new arrivals (#10)', () => {
    it('dismisses the head after 8s even when later notifications keep arriving < 8s apart', () => {
        const { result } = renderHook(() => useNotificationQueue());

        // Head arrives at t=0.
        act(() => {
            emit!({ message: 'first', level: 'info' });
        });
        expect(result.current.items.map((i) => i.message)).toEqual(['first']);

        // A distinct notification arrives at t=5s (< 8s) — must NOT reset the
        // head's auto-dismiss timer.
        act(() => {
            vi.advanceTimersByTime(5000);
            emit!({ message: 'second', level: 'info' });
        });
        expect(result.current.items.map((i) => i.message)).toEqual(['first', 'second']);

        // At t=8s the head ('first') must auto-dismiss despite 'second' having
        // arrived in between. Before the fix, the [items] dependency restarted
        // the timer on each arrival and 'first' would still be present here.
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(result.current.items.map((i) => i.message)).toEqual(['second']);
    });
});

describe('useNotificationQueue — dismissCurrent clears the displayed head (#11)', () => {
    it('removes the head item (the one the toast renders), not a tail item', () => {
        const { result } = renderHook(() => useNotificationQueue());

        act(() => {
            emit!({ message: 'oldest', level: 'info' });
            emit!({ message: 'newest', level: 'info' });
        });
        expect(result.current.items.map((i) => i.message)).toEqual(['oldest', 'newest']);

        act(() => {
            result.current.dismissCurrent();
        });

        // The head ('oldest', which the toast shows as the current item) is gone.
        expect(result.current.items.map((i) => i.message)).toEqual(['newest']);
    });
});

describe('useNotificationQueue — repeated messages', () => {
    const action = { label: 'Retry', isValid: () => true, execute: () => true };

    it('shows a repeat without an action once, with one history entry', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'same', level: 'info' });
            emit!({ message: 'same', level: 'info' });
        });

        expect(result.current.items).toHaveLength(1);
        expect(readHistory()).toHaveLength(1);
    });

    it.each([
        { first: 'error', second: 'info' },
        { first: 'info', second: 'error' },
    ] as const)('keeps an $first and an $second with the same words apart', ({ first, second }) => {
        const { result } = renderHook(() => useNotificationQueue());

        act(() => {
            emit!({ message: 'same', level: first });
            emit!({ message: 'same', level: second });
        });

        expect(result.current.items.map((item) => item.level)).toEqual([first, second]);
        expect(readHistory().map((item) => item.level)).toEqual([second, first]);
    });

    it('replaces a queued notice in its place when the repeat has an action', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'first', level: 'info' });
            emit!({ message: 'same', level: 'error', action });
            emit!({ message: 'third', level: 'info' });
        });
        const replaced = result.current.items[1]!;

        act(() => {
            emit!({ message: 'same', level: 'error', action });
        });

        expect(result.current.items.map((item) => item.message)).toEqual(['first', 'same', 'third']);
        expect(result.current.items[1]!.id).not.toBe(replaced.id);
        expect(readHistory().map((item) => item.message)).toEqual(['same', 'third', 'same', 'first']);
        expect(readHistory()[0]!.id).toBe(result.current.items[1]!.id);
        expect(readHistory()[2]).toEqual(replaced);
    });

    it('keeps a new offer that replaces a finished one, instead of running out the old 8 seconds', async () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'same', level: 'info', action });
        });
        await act(async () => {
            await runNotificationAction(readHistory()[0]!.id);
        });
        act(() => {
            vi.advanceTimersByTime(5000);
            emit!({ message: 'same', level: 'info', action });
        });

        act(() => {
            vi.advanceTimersByTime(60_000);
        });

        expect(result.current.items).toHaveLength(1);
        expect(result.current.items[0]).toMatchObject({ actionStatus: 'idle' });
    });

    it('tells a staying error again under the same id, moving its one history entry to the front', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'full', level: 'error' });
            emit!({ message: 'later', level: 'info' });
        });
        const first = result.current.items[0]!;
        act(() => {
            markAllNotificationsRead();
        });

        act(() => {
            vi.advanceTimersByTime(8000);
            emit!({ message: 'full', level: 'error' });
        });

        expect(result.current.items.map((item) => item.message)).toEqual(['full', 'later']);
        expect(result.current.items[0]).toMatchObject({ id: first.id, told: 2, read: false });
        expect(result.current.items[0]!.timestamp).toBe(first.timestamp + 8000);
        expect(readHistory().map((item) => item.message)).toEqual(['full', 'later']);
        expect(readHistory()[0]).toEqual(result.current.items[0]);
    });

    it('tells a burst of one failure once, and again 8 seconds after it was last told', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'full', level: 'error' });
        });

        act(() => {
            vi.advanceTimersByTime(7999);
            emit!({ message: 'full', level: 'error' });
        });
        expect(result.current.items[0]).toMatchObject({ told: 1 });
        act(() => {
            vi.advanceTimersByTime(1);
            emit!({ message: 'full', level: 'error' });
        });

        expect(result.current.items[0]).toMatchObject({ told: 2 });
        expect(readHistory()).toHaveLength(1);
    });

    it('records a notice repeated after it has waited 8 seconds behind an error', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'failure', level: 'error' });
            emit!({ message: 'Project saved', level: 'success' });
        });
        const waiting = result.current.items[1]!;
        act(() => {
            markAllNotificationsRead();
        });

        act(() => {
            vi.advanceTimersByTime(8000);
            emit!({ message: 'Project saved', level: 'success' });
        });

        expect(result.current.items[1]).toMatchObject({ id: waiting.id, told: 2, read: false });
        expect(readHistory().map((item) => item.message)).toEqual(['Project saved', 'failure']);
        expect(countUnread(readHistory())).toBe(1);
    });

    it.each(['error', 'info'] as const)(
        'raises a new %s after its offer finished, and keeps the finished one in the history',
        async (level) => {
            const { result } = renderHook(() => useNotificationQueue());
            act(() => {
                emit!({ message: 'full', level, action });
            });
            const offered = result.current.items[0]!;
            await act(async () => {
                await runNotificationAction(offered.id);
            });

            act(() => {
                emit!({ message: 'full', level });
            });

            expect(result.current.items).toHaveLength(1);
            expect(result.current.items[0]!.id).not.toBe(offered.id);
            expect(readHistory().map((item) => item.id)).toEqual([result.current.items[0]!.id, offered.id]);
            expect(readHistory()[1]).toMatchObject({ actionStatus: 'success' });
        }
    );

    it('ignores a repeat without an action while the error still offers one', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'full', level: 'error', action });
        });
        const offered = result.current.items[0]!;

        act(() => {
            emit!({ message: 'full', level: 'error' });
        });

        expect(result.current.items).toEqual([offered]);
        expect(readHistory()).toEqual([offered]);
    });
});

describe('useNotificationQueue — which notices stay', () => {
    it('keeps an error at the head past 8 seconds, with later arrivals queued behind it', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'failure', level: 'error' });
            emit!({ message: 'later', level: 'info' });
        });

        act(() => {
            vi.advanceTimersByTime(60_000);
        });

        expect(result.current.current?.message).toBe('failure');
        expect(result.current.items.map((item) => item.message)).toEqual(['failure', 'later']);
    });

    it.each([
        { outcome: 'succeeded', isValid: true, answer: true, remaining: 0 },
        { outcome: 'went stale', isValid: false, answer: true, remaining: 0 },
        { outcome: 'was refused', isValid: true, answer: false, remaining: 1 },
    ])('leaves $remaining notice 8 seconds after its action $outcome', async ({ isValid, answer, remaining }) => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({
                message: 'offer',
                level: 'warning',
                action: { label: 'Retry', isValid: () => isValid, execute: () => answer },
            });
        });
        act(() => {
            vi.advanceTimersByTime(60_000);
        });
        expect(result.current.items).toHaveLength(1);

        await act(async () => {
            await runNotificationAction(readHistory()[0]!.id);
        });
        act(() => {
            vi.advanceTimersByTime(8000);
        });

        expect(result.current.items).toHaveLength(remaining);
    });

    it('gives a notice told again on screen its 8 seconds from the retelling', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'failure', level: 'error' });
            emit!({ message: 'Project saved', level: 'success' });
        });
        act(() => {
            vi.advanceTimersByTime(20_000);
        });
        act(() => {
            result.current.dismissCurrent();
        });
        act(() => {
            vi.advanceTimersByTime(7999);
        });

        act(() => {
            emit!({ message: 'Project saved', level: 'success' });
        });
        act(() => {
            vi.advanceTimersByTime(7999);
        });
        expect(result.current.current).toMatchObject({ message: 'Project saved', told: 2 });
        act(() => {
            vi.advanceTimersByTime(1);
        });

        expect(result.current.items).toHaveLength(0);
    });

    it('does not run the 8 seconds while the toast is held, and starts them again afterwards', () => {
        const { result, rerender } = renderHook((held: boolean) => useNotificationQueue({ held }), {
            initialProps: true,
        });
        act(() => {
            emit!({ message: 'first', level: 'info' });
        });
        act(() => {
            vi.advanceTimersByTime(60_000);
        });
        expect(result.current.items).toHaveLength(1);

        rerender(false);
        act(() => {
            vi.advanceTimersByTime(8000);
        });

        expect(result.current.items).toHaveLength(0);
    });
});

describe('useNotificationQueue — session history', () => {
    it('retains auto-dismissed entries as unread history', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'first', level: 'info' });
            emit!({ message: 'second', level: 'warning' });
        });
        act(() => {
            vi.advanceTimersByTime(8000);
        });

        expect(result.current.items.map((item) => item.message)).toEqual(['second']);
        expect(readHistory().map((item) => item.message)).toEqual(['second', 'first']);
        expect(readHistory()[1]).toMatchObject({ message: 'first', read: false });
        expect(countUnread(readHistory())).toBe(2);
    });

    it('bounds history and preserves queue deduplication', () => {
        renderHook(() => useNotificationQueue());
        act(() => {
            for (let index = 0; index < 55; index++) {
                emit!({ message: `notification-${index}`, level: 'info' });
            }
            emit!({ message: 'notification-54', level: 'info' });
        });

        expect(readHistory()).toHaveLength(50);
        expect(readHistory()[0]?.message).toBe('notification-54');
        expect(readHistory()[49]?.message).toBe('notification-5');
        expect(readHistory().filter((item) => item.message === 'notification-54')).toHaveLength(1);
    });

    it('drops the expiring notices the history lets go of from the queue, and keeps the staying ones', () => {
        const { result } = renderHook(() => useNotificationQueue());

        act(() => {
            emit!({ message: 'failure', level: 'error' });
            for (let index = 0; index < 55; index++) {
                emit!({ message: `notification-${index}`, level: 'info' });
            }
        });

        expect(result.current.items).toHaveLength(51);
        expect(result.current.items[0]?.message).toBe('failure');
        expect(result.current.items[1]?.message).toBe('notification-5');
    });

    it('lets a burst drain in full when no queued notice stays', () => {
        const { result } = renderHook(() => useNotificationQueue());

        act(() => {
            for (let index = 0; index < 55; index++) {
                emit!({ message: `notification-${index}`, level: 'info' });
            }
        });

        expect(result.current.items).toHaveLength(55);
        expect(readHistory()).toHaveLength(50);
    });

    it('keeps the notice on screen queued after the history lets it go', () => {
        const { result } = renderHook(() => useNotificationQueue({ held: true }));
        act(() => {
            emit!({ message: 'shown', level: 'info' });
        });

        act(() => {
            emit!({ message: 'failure', level: 'error' });
            for (let index = 0; index < 55; index++) {
                emit!({ message: `notification-${index}`, level: 'info' });
            }
        });

        expect(result.current.current?.message).toBe('shown');
        expect(result.current.items[0]?.message).toBe('shown');
        expect(readHistory().some((item) => item.message === 'shown')).toBe(false);
    });

    it('acknowledges toast dismissal and removes only the chosen queued history entry', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'first', level: 'info' });
            emit!({ message: 'second', level: 'info' });
            emit!({ message: 'third', level: 'info' });
        });
        const firstId = readHistory()[2]!.id;
        const secondId = readHistory()[1]!.id;
        const thirdId = readHistory()[0]!.id;

        act(() => {
            result.current.dismissCurrent();
        });
        expect(result.current.items.map((item) => item.message)).toEqual(['second', 'third']);
        expect(readHistory().find((item) => item.id === firstId)).toMatchObject({ read: true });
        expect(readHistory().find((item) => item.id === secondId)).toMatchObject({ read: false });

        act(() => {
            dismissNotification(secondId);
        });
        expect(result.current.items.map((item) => item.message)).toEqual(['third']);
        expect(readHistory().map((item) => item.id)).toEqual([thirdId, firstId]);
        expect(readHistory().some((item) => item.id === secondId)).toBe(false);

        act(() => {
            markAllNotificationsRead();
        });
        expect(countUnread(readHistory())).toBe(0);
    });

    it('refuses an action when its original target is stale', async () => {
        renderHook(() => useNotificationQueue());
        let target = 'original';
        const execute = vi.fn();
        act(() => {
            emit!({
                message: 'Undo available',
                level: 'info',
                action: {
                    label: 'Undo',
                    isValid: () => target === 'original',
                    execute,
                },
            });
        });
        const id = readHistory()[0]!.id;
        target = 'replacement';

        await act(async () => {
            await runNotificationAction(id);
        });

        expect(execute).not.toHaveBeenCalled();
        expect(readHistory()[0]).toMatchObject({ actionStatus: 'stale' });
    });

    it('executes a valid action and reports a producer refusal', async () => {
        renderHook(() => useNotificationQueue());
        const execute = vi.fn().mockResolvedValue(undefined);
        const refuse = vi.fn().mockResolvedValue(false);
        act(() => {
            emit!({
                message: 'Valid action',
                level: 'info',
                action: { label: 'Retry', isValid: () => true, execute },
            });
            emit!({
                message: 'Refused action',
                level: 'warning',
                action: { label: 'Locate', isValid: () => true, execute: refuse },
            });
        });

        await act(async () => {
            await runNotificationAction(readHistory()[1]!.id);
            await runNotificationAction(readHistory()[0]!.id);
        });

        expect(execute).toHaveBeenCalledTimes(1);
        expect(refuse).toHaveBeenCalledTimes(1);
        expect(readHistory()[1]).toMatchObject({ actionStatus: 'success' });
        expect(readHistory()[0]).toMatchObject({
            actionStatus: 'refused',
            actionFeedback: 'The action was refused.',
        });
    });
});
