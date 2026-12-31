import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type ConfirmPayload, type NotifyPayload, type PromptPayload } from '#/utils/Notification/notificationEventBus';

import { ConfirmDialog } from '../ConfirmDialog';
import { NotificationToast } from '../NotificationToast';
import { onConfirmation } from '../onConfirmation';
import { onNotification } from '../onNotification';
import { PromptDialog } from '../PromptDialog';

const handlers: {
    confirm: null | ((payload: ConfirmPayload) => void);
    notify: null | ((payload: NotifyPayload) => void);
    prompt: null | ((payload: PromptPayload) => void);
} = { confirm: null, notify: null, prompt: null };

const mockEventBus = {
    on: (event: string, handler: never) => {
        if (event === 'ui.confirm') {
            handlers.confirm = handler;
        }
        if (event === 'ui.prompt') {
            handlers.prompt = handler;
        }
        if (event === 'ui.notify') {
            handlers.notify = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

const App = () => (
    <>
        <button type="button">Transport</button>
        <ConfirmDialog />
        <NotificationToast />
    </>
);

const settle = async (): Promise<void> => {
    await act(async () => {});
};

const ask = async (confirmLabel?: string): Promise<ReturnType<typeof vi.fn>> => {
    const resolve = vi.fn();
    const question = { id: 'confirm-1', message: 'Disconnect the folder?', variant: 'danger' as const };
    act(() => {
        handlers.confirm!({ ...question, confirmLabel, resolve });
    });
    await settle();
    return resolve;
};

const warn = async (message = 'The folder could not be read'): Promise<void> => {
    act(() => {
        handlers.notify!({ message, level: 'warning' });
    });
    await settle();
};

const key = (name: string): HTMLElement => screen.getByRole('button', { name });
const getToast = (): HTMLElement => screen.getByTestId('notification-toast');
const getDismiss = (): HTMLElement => within(getToast()).getByRole('button', { name: 'Dismiss notification' });

/** Presses a key where the focus is, as the browser would. */
const press = (name: string, init: { shiftKey?: boolean; repeat?: boolean } = {}): void => {
    act(() => {
        fireEvent.keyDown(document.activeElement!, { key: name, ...init });
    });
};

/** Return on a button, as the browser answers it: the button is pressed unless the keystroke is cancelled. */
const pressReturn = ({ repeat }: { repeat: boolean }): void => {
    const button = document.activeElement!;
    act(() => {
        if (fireEvent.keyDown(button, { key: 'Enter', repeat })) {
            fireEvent.click(button);
        }
    });
};

describe('NotificationToast reached from a question', () => {
    beforeEach(() => {
        injectDependencies(onConfirmation, { eventBus: mockEventBus });
        injectDependencies(onNotification, { eventBus: mockEventBus });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('takes no focus on arrival, and comes after the last key in the Tab order, both ways round', async () => {
        render(<App />);
        await settle();
        await ask();

        await warn();
        expect(key('Cancel')).toHaveFocus();

        act(() => key('OK').focus());
        press('Tab');
        expect(getDismiss()).toHaveFocus();
        press('Tab');
        expect(key('Cancel')).toHaveFocus();
        press('Tab', { shiftKey: true });
        expect(getDismiss()).toHaveFocus();
        press('Tab', { shiftKey: true });
        expect(key('OK')).toHaveFocus();
    });

    it('focuses Cancel for a question that replaces one while the card holds the focus', async () => {
        render(<App />);
        await settle();
        await ask();
        await warn();
        act(() => getDismiss().focus());

        await ask();

        expect(key('Cancel')).toHaveFocus();
    });

    it('leaves the card its focus for a question replaced beneath another dialog', async () => {
        render(
            <>
                <App />
                <PromptDialog />
            </>
        );
        await settle();
        await ask();
        act(() => {
            handlers.prompt!({ id: 'prompt-1', message: 'Track name', resolve: vi.fn() });
        });
        await settle();
        await warn();
        act(() => getDismiss().focus());

        await ask();

        expect(getDismiss()).toHaveFocus();
    });

    it('keeps the app behind out of reach, and the card exposed to a screen reader', async () => {
        render(<App />);
        await settle();
        await warn();
        const transport = key('Transport');

        await ask();

        expect(transport.closest('[aria-hidden="true"]')).not.toBeNull();
        expect(getToast().closest('[aria-hidden="true"]')).toBeNull();
        expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-modal');
        act(() => getDismiss().focus());
        expect(getDismiss()).toHaveFocus();
        act(() => transport.focus());
        expect(transport).not.toHaveFocus();
    });

    it('leaves the question unanswered for Return on the card', async () => {
        render(<App />);
        await settle();
        const resolve = await ask();
        await warn();
        act(() => getDismiss().focus());

        press('Enter');

        expect(resolve).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('does not press Delete for a Return still held after it dismissed the card', async () => {
        render(<App />);
        await settle();
        const resolve = await ask('Delete');
        await warn();
        act(() => key('Delete').focus());
        press('Tab');
        expect(getDismiss()).toHaveFocus();

        pressReturn({ repeat: false });
        expect(key('Delete')).toHaveFocus();
        pressReturn({ repeat: true });

        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(resolve).not.toHaveBeenCalled();

        pressReturn({ repeat: false });
        expect(resolve).toHaveBeenCalledWith(true);
    });

    it('closes only the notice for Escape on the card, and puts the focus back where it was', async () => {
        render(<App />);
        await settle();
        const resolve = await ask();
        await warn();
        act(() => key('OK').focus());
        press('Tab');

        press('Escape');

        expect(screen.queryByTestId('notification-toast')).not.toBeInTheDocument();
        expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true');
        expect(resolve).not.toHaveBeenCalled();
        expect(key('OK')).toHaveFocus();
    });

    it('keeps the question open for an Escape still held after it closed the card', async () => {
        render(<App />);
        await settle();
        const resolve = await ask();
        await warn();
        act(() => key('OK').focus());
        press('Tab');

        press('Escape');
        press('Escape', { repeat: true });

        expect(key('OK')).toHaveFocus();
        expect(resolve).not.toHaveBeenCalled();

        press('Escape');
        expect(resolve).toHaveBeenCalledWith(false);
    });

    it.each(['Delete', 'Backspace'])('keeps %s on the card from the app behind', async (name) => {
        const shortcut = vi.fn();
        window.addEventListener('keydown', shortcut);
        render(<App />);
        await settle();
        await ask();
        await warn();
        act(() => getDismiss().focus());

        press(name);

        window.removeEventListener('keydown', shortcut);
        expect(shortcut).not.toHaveBeenCalled();
    });
});
