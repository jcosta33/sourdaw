import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type PromptPayload } from '#/utils/Notification/notificationEventBus';

import { onPrompt } from '../onPrompt';
import { PromptDialog } from '../PromptDialog';

const promptHandlerRef: {
    current: null | ((payload: PromptPayload) => void);
} = { current: null };

const mockEventBus = {
    on: (event: string, handler: (payload: PromptPayload) => void) => {
        if (event === 'ui.prompt') {
            promptHandlerRef.current = handler;
        }
        return () => {};
    },
    emit: vi.fn(),
};

function makePayload(overrides: Partial<PromptPayload>): PromptPayload {
    return {
        id: 'prompt-1',
        message: 'New track name',
        resolve: vi.fn(),
        ...overrides,
    };
}

async function renderAndGetHandler(): Promise<(payload: PromptPayload) => void> {
    promptHandlerRef.current = null;
    render(<PromptDialog />);
    await waitFor(() => {
        expect(promptHandlerRef.current).not.toBeNull();
    });
    return promptHandlerRef.current!;
}

describe('PromptDialog', () => {
    beforeEach(() => {
        injectDependencies(onPrompt, { eventBus: mockEventBus });
    });

    it('renders nothing until a ui.prompt event arrives, then shows the dialog with the prefilled initial value', async () => {
        const fire = await renderAndGetHandler();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

        act(() => {
            fire(makePayload({ title: 'Rename Track', initialValue: 'Old Track' }));
        });

        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(screen.getByText('Rename Track')).toBeInTheDocument();
        expect(screen.getByText('New track name')).toBeInTheDocument();
        expect(screen.getByRole('textbox')).toHaveValue('Old Track');
    });

    // jsdom lays nothing out, so this pins what keeps a window with a long title on a small screen.
    it('caps the window and the title, and scrolls the title with the message above the field', async () => {
        const fire = await renderAndGetHandler();
        const title = `Rename ${'Bass'.repeat(80)}`;
        act(() => {
            fire(makePayload({ title }));
        });

        const text = screen.getByText(title).parentElement;
        expect(screen.getByRole('dialog')).toHaveClass('flex', 'flex-col', 'max-h-[calc(100dvh-2rem)]');
        expect(screen.getByText(title)).toHaveClass('line-clamp-3');
        expect(screen.getByRole('dialog')).toHaveAccessibleName(title);
        expect(text).toHaveClass('min-h-0', 'overflow-y-auto');
        expect(text).toContainElement(screen.getByText('New track name'));
        expect(text).not.toContainElement(screen.getByRole('textbox'));
    });

    it('submits the trimmed input value on Enter and closes', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });

        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: '  New Name  ' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(resolve).toHaveBeenCalledWith('New Name');
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('keeps the focused prompt open without canceling the browser default for composing Escape', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve, initialValue: 'Old Track' }));
        });
        const input = screen.getByRole('textbox');
        await waitFor(() => {
            expect(input).toHaveFocus();
        });

        const composingEscape = new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
        });
        fireEvent(input, composingEscape);

        expect(resolve).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(input).toHaveFocus();
        expect(composingEscape.defaultPrevented).toBe(false);
    });

    it('resolves null on Escape and closes', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve, initialValue: 'Old Track' }));
        });

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });

        expect(resolve).toHaveBeenCalledWith(null);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('resolves null when submitted with a whitespace-only value', async () => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });

        const input = screen.getByRole('textbox');
        fireEvent.change(input, { target: { value: '   ' } });
        fireEvent.keyDown(input, { key: 'Enter' });

        expect(resolve).toHaveBeenCalledWith(null);
    });

    it('auto-resolves a pending prompt to null when a second ui.prompt overlaps, and shows the new prompt focused and selected', async () => {
        const fire = await renderAndGetHandler();
        const firstResolve = vi.fn();
        const secondResolve = vi.fn();

        act(() => {
            fire(makePayload({ id: 'prompt-1', message: 'First prompt', resolve: firstResolve }));
        });
        await waitFor(() => {
            expect(screen.getByRole('textbox')).toHaveFocus();
        });
        screen.getByRole('button', { name: 'Cancel' }).focus();

        act(() => {
            fire(
                makePayload({
                    id: 'prompt-2',
                    message: 'Second prompt',
                    initialValue: 'Second value',
                    resolve: secondResolve,
                })
            );
        });

        expect(firstResolve).toHaveBeenCalledWith(null);
        expect(secondResolve).not.toHaveBeenCalled();
        expect(screen.getByText('Second prompt')).toBeInTheDocument();
        expect(screen.queryByText('First prompt')).not.toBeInTheDocument();
        const field = screen.getByRole<HTMLInputElement>('textbox');
        expect(field).toHaveValue('Second value');
        await waitFor(() => {
            expect(document.activeElement).toBe(field);
        });
        expect(field.selectionStart).toBe(0);
        expect(field.selectionEnd).toBe('Second value'.length);
    });

    it('focuses the field with its prefilled text selected when a prompt opens', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ initialValue: 'Old Track' }));
        });

        const field = screen.getByRole<HTMLInputElement>('textbox');
        await waitFor(() => {
            expect(document.activeElement).toBe(field);
        });
        expect(field.selectionStart).toBe(0);
        expect(field.selectionEnd).toBe('Old Track'.length);
    });

    // A notice lifts itself off the marked foot, so the field has to be part of it.
    it('marks the field and the keys as the foot, the main key last', async () => {
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ confirmLabel: 'Rename' }));
        });

        const foot = screen.getByRole('textbox').parentElement;
        expect(foot).toHaveAttribute('data-slot', 'dialog-footer');
        expect(foot).toContainElement(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.getByRole('button', { name: 'Rename' })).toHaveAttribute('data-variant', 'primary');
    });

    it.each(['Delete', 'Backspace'])('keeps %s from the window shortcut layer', async (key) => {
        const fire = await renderAndGetHandler();
        const resolve = vi.fn();
        act(() => {
            fire(makePayload({ resolve }));
        });
        const windowKeyDown = vi.fn();
        window.addEventListener('keydown', windowKeyDown);

        const onCancelKey = fireEvent.keyDown(screen.getByRole('button', { name: 'Cancel' }), { key });
        const inField = fireEvent.keyDown(screen.getByRole('textbox'), { key });
        window.removeEventListener('keydown', windowKeyDown);

        expect(windowKeyDown).not.toHaveBeenCalled();
        // The default action stays, so the field still deletes its own text.
        expect(onCancelKey).toBe(true);
        expect(inField).toBe(true);
        expect(resolve).not.toHaveBeenCalled();
    });

    it('pulls focus back to the field when something outside the open dialog takes it', async () => {
        render(<button type="button">Outside</button>);
        const fire = await renderAndGetHandler();
        act(() => {
            fire(makePayload({ initialValue: 'Old Track' }));
        });
        const field = screen.getByRole('textbox');
        await waitFor(() => {
            expect(field).toHaveFocus();
        });

        screen.getByRole('button', { name: 'Outside', hidden: true }).focus();

        expect(document.activeElement).toBe(field);
    });
});
