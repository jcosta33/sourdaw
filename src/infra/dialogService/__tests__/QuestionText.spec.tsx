import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type ConfirmPayload, type PromptPayload } from '#/utils/Notification/notificationEventBus';

import { ConfirmDialog } from '../ConfirmDialog';
import { onConfirmation } from '../onConfirmation';
import { onPrompt } from '../onPrompt';
import { PromptDialog } from '../PromptDialog';

const confirmHandlerRef: { current: null | ((payload: ConfirmPayload) => void) } = { current: null };
const promptHandlerRef: { current: null | ((payload: PromptPayload) => void) } = { current: null };

const confirmBus = {
    on: (_event: string, handler: (payload: ConfirmPayload) => void) => {
        confirmHandlerRef.current = handler;
        return () => {};
    },
    emit: vi.fn(),
};

const promptBus = {
    on: (_event: string, handler: (payload: PromptPayload) => void) => {
        promptHandlerRef.current = handler;
        return () => {};
    },
    emit: vi.fn(),
};

const sizeWatches: { target: Element; report: () => void }[] = [];

class ReportingResizeObserver implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
        sizeWatches.push({ target, report: () => this.callback([], this) });
    }
    unobserve(): void {}
    disconnect(): void {}
}

/** jsdom lays nothing out, so the block is given its heights and its observer is told, as a browser would. */
const layOut = (block: HTMLElement, sizes: { content: number; room: number }): void => {
    Object.defineProperties(block, {
        scrollHeight: { configurable: true, value: sizes.content },
        clientHeight: { configurable: true, value: sizes.room },
    });
    act(() => {
        for (const watch of sizeWatches) {
            if (watch.target === block) {
                watch.report();
            }
        }
    });
};

const TITLE = 'Leave “Song” and delete 5 branches?';

const askDanger = async (): Promise<{ block: HTMLElement; resolve: (ok: boolean) => void }> => {
    render(<ConfirmDialog />);
    await waitFor(() => expect(confirmHandlerRef.current).not.toBeNull());
    const resolve = vi.fn<(ok: boolean) => void>();
    act(() => {
        confirmHandlerRef.current!({
            id: 'confirm-1',
            title: TITLE,
            fate: { removes: { what: 'The branches' }, undo: 'Not possible' },
            confirmLabel: 'Delete branches',
            variant: 'danger',
            resolve,
        });
    });
    return { block: screen.getByText(TITLE).parentElement!, resolve };
};

const cancelKey = (): HTMLElement => screen.getByRole('button', { name: 'Cancel' });
const confirmKey = (): HTMLElement => screen.getByRole('button', { name: 'Delete branches' });

describe('the text of a question that does not fit its window', () => {
    beforeEach(() => {
        sizeWatches.length = 0;
        confirmHandlerRef.current = null;
        promptHandlerRef.current = null;
        vi.stubGlobal('ResizeObserver', ReportingResizeObserver);
        injectDependencies(onConfirmation, { eventBus: confirmBus });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('leaves the Tab order to the keys while the text fits', async () => {
        const { block } = await askDanger();

        layOut(block, { content: 200, room: 200 });
        expect(cancelKey()).toHaveFocus();
        act(() => confirmKey().focus());
        fireEvent.keyDown(confirmKey(), { key: 'Tab' });

        expect(cancelKey()).toHaveFocus();
        expect(block).not.toHaveAttribute('tabindex');
        expect(screen.queryByRole('region')).not.toBeInTheDocument();
    });

    it('takes text that does not fit into the Tab order, named and ringed, and leaves focus on Cancel', async () => {
        const { block } = await askDanger();

        layOut(block, { content: 213, room: 200 });
        expect(cancelKey()).toHaveFocus();
        expect(screen.getByRole('region', { name: 'Details' })).toBe(block);
        expect(block).toHaveClass('focus-visible:ring-1', 'focus-visible:ring-ring');
        act(() => confirmKey().focus());
        fireEvent.keyDown(confirmKey(), { key: 'Tab' });

        expect(block).toHaveFocus();
    });

    it('keeps the keys that scroll or delete from the window behind', async () => {
        const { block } = await askDanger();
        layOut(block, { content: 213, room: 200 });
        const heardByWindow = vi.fn();
        window.addEventListener('keydown', heardByWindow);
        act(() => block.focus());

        for (const key of ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'End', 'Home', ' ', 'Delete', 'Backspace']) {
            fireEvent.keyDown(block, { key });
        }
        expect(heardByWindow).not.toHaveBeenCalled();
        fireEvent.keyDown(block, { key: 'a' });
        window.removeEventListener('keydown', heardByWindow);

        expect(heardByWindow).toHaveBeenCalledOnce();
    });

    it('answers a destructive question with Cancel on Return from the text', async () => {
        const { block, resolve } = await askDanger();
        layOut(block, { content: 213, room: 200 });
        act(() => block.focus());

        fireEvent.keyDown(block, { key: 'Enter' });

        expect(resolve).toHaveBeenCalledExactlyOnceWith(false);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('cancels on Escape from the text', async () => {
        const { block, resolve } = await askDanger();
        layOut(block, { content: 213, room: 200 });
        act(() => block.focus());

        fireEvent.keyDown(block, { key: 'Escape' });

        expect(resolve).toHaveBeenCalledExactlyOnceWith(false);
    });

    it('follows the window as it shrinks and grows, without dropping focus from the text', async () => {
        const { block } = await askDanger();
        layOut(block, { content: 200, room: 270 });
        expect(block).not.toHaveAttribute('tabindex');

        layOut(block, { content: 213, room: 200 });
        act(() => block.focus());
        layOut(block, { content: 200, room: 270 });
        expect(block).toHaveFocus();
        expect(block).toHaveAttribute('tabindex', '0');

        act(() => cancelKey().focus());
        expect(block).not.toHaveAttribute('tabindex');
    });

    it('does the same for a prompt, leaving focus on its field', async () => {
        // Both subscriptions ask for the same bus and each injection clears the last, so the prompt's goes in here.
        injectDependencies(onPrompt, { eventBus: promptBus });
        render(<PromptDialog />);
        await waitFor(() => expect(promptHandlerRef.current).not.toBeNull());
        act(() => {
            promptHandlerRef.current!({ id: 'prompt-1', title: TITLE, message: 'New name', resolve: vi.fn() });
        });
        const block = screen.getByText(TITLE).parentElement!;

        layOut(block, { content: 213, room: 200 });
        expect(screen.getByRole('textbox')).toHaveFocus();
        const submit = screen.getByRole('button', { name: 'OK' });
        act(() => submit.focus());
        fireEvent.keyDown(submit, { key: 'Tab' });

        expect(block).toHaveFocus();
    });
});
