import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
        expect(result.current.history).toHaveLength(1);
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
        expect(result.current.history.map((item) => item.message)).toEqual(['same', 'third', 'same', 'first']);
        expect(result.current.history[0]!.id).toBe(result.current.items[1]!.id);
        expect(result.current.history[2]).toEqual(replaced);
    });

    it('keeps a new offer that replaces a finished one, instead of running out the old 8 seconds', async () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'same', level: 'info', action });
        });
        await act(async () => {
            await result.current.runAction(result.current.history[0]!.id);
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

    it('tells a staying error again, with one history entry that is unread', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'full', level: 'error' });
            emit!({ message: 'later', level: 'info' });
        });
        const firstId = result.current.items[0]!.id;
        act(() => {
            result.current.markAllRead();
        });

        act(() => {
            emit!({ message: 'full', level: 'error' });
        });

        expect(result.current.items.map((item) => item.message)).toEqual(['full', 'later']);
        expect(result.current.items[0]!.id).not.toBe(firstId);
        expect(result.current.history.map((item) => item.message)).toEqual(['full', 'later']);
        expect(result.current.history[0]).toMatchObject({ id: result.current.items[0]!.id, read: false });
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
            await result.current.runAction(result.current.history[0]!.id);
        });
        act(() => {
            vi.advanceTimersByTime(8000);
        });

        expect(result.current.items).toHaveLength(remaining);
    });

    it('does not run the 8 seconds while expiry is paused, and starts them again afterwards', () => {
        const { result, rerender } = renderHook((expiryPaused: boolean) => useNotificationQueue({ expiryPaused }), {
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
        expect(result.current.history.map((item) => item.message)).toEqual(['second', 'first']);
        expect(result.current.history[1]).toMatchObject({ message: 'first', read: false });
        expect(result.current.unreadCount).toBe(2);
    });

    it('bounds history and preserves queue deduplication', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            for (let index = 0; index < 55; index++) {
                emit!({ message: `notification-${index}`, level: 'info' });
            }
            emit!({ message: 'notification-54', level: 'info' });
        });

        expect(result.current.history).toHaveLength(50);
        expect(result.current.history[0]?.message).toBe('notification-54');
        expect(result.current.history[49]?.message).toBe('notification-5');
        expect(result.current.history.filter((item) => item.message === 'notification-54')).toHaveLength(1);
    });

    it('acknowledges toast dismissal and removes only the chosen queued history entry', () => {
        const { result } = renderHook(() => useNotificationQueue());
        act(() => {
            emit!({ message: 'first', level: 'info' });
            emit!({ message: 'second', level: 'info' });
            emit!({ message: 'third', level: 'info' });
        });
        const firstId = result.current.history[2]!.id;
        const secondId = result.current.history[1]!.id;
        const thirdId = result.current.history[0]!.id;

        act(() => {
            result.current.dismissCurrent();
        });
        expect(result.current.items.map((item) => item.message)).toEqual(['second', 'third']);
        expect(result.current.history.find((item) => item.id === firstId)).toMatchObject({ read: true });
        expect(result.current.history.find((item) => item.id === secondId)).toMatchObject({ read: false });

        act(() => {
            result.current.dismissNotification(secondId);
        });
        expect(result.current.items.map((item) => item.message)).toEqual(['third']);
        expect(result.current.history.map((item) => item.id)).toEqual([thirdId, firstId]);
        expect(result.current.history.some((item) => item.id === secondId)).toBe(false);

        act(() => {
            result.current.markAllRead();
        });
        expect(result.current.unreadCount).toBe(0);
    });

    it('refuses an action when its original target is stale', async () => {
        const { result } = renderHook(() => useNotificationQueue());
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
        const id = result.current.history[0]!.id;
        target = 'replacement';

        await act(async () => {
            await result.current.runAction(id);
        });

        expect(execute).not.toHaveBeenCalled();
        expect(result.current.history[0]).toMatchObject({ actionStatus: 'stale' });
    });

    it('executes a valid action and reports a producer refusal', async () => {
        const { result } = renderHook(() => useNotificationQueue());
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
            await result.current.runAction(result.current.history[1]!.id);
            await result.current.runAction(result.current.history[0]!.id);
        });

        expect(execute).toHaveBeenCalledTimes(1);
        expect(refuse).toHaveBeenCalledTimes(1);
        expect(result.current.history[1]).toMatchObject({ actionStatus: 'success' });
        expect(result.current.history[0]).toMatchObject({
            actionStatus: 'refused',
            actionFeedback: 'The action was refused.',
        });
    });
});
