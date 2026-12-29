import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    clearUndoHistory,
    pushUndoEntry,
    undo,
    undoRecordingSettlementPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';
import { CommandPalette } from '#/modules/CommandInterface/presentations/views';

import { defaultWorkspaceState } from '../../../models/WorkspaceState';
import { workspaceStore } from '../../../stores/workspaceStore';
import { openUndoHistory } from '../../../useCases/togglePanel/panelToggles/openUndoHistory';
import { toggleCommandPalette } from '../../../useCases/togglePanel/panelToggles/toggleCommandPalette';
import { toggleUndoHistory } from '../../../useCases/togglePanel/panelToggles/toggleUndoHistory';
import { useUndoAvailability } from '../../hooks/useUndoState';
import { UndoRedoButtons } from '../Transport/UndoRedoButtons';
import { classifyKeydown } from '../virtualKeyboard/keyboardKeys';

const Keys = (): ReactElement => {
    const { canUndo, canRedo } = useUndoAvailability();
    return <UndoRedoButtons canUndo={canUndo} canRedo={canRedo} />;
};

// The keys render the history panel beside them.
const renderBarWithPanel = () =>
    render(
        <div role="toolbar" aria-label="Transport controls">
            <button type="button" aria-label="Stop" />
            <Keys />
        </div>
    );

const undoKey = (): HTMLElement => screen.getByRole('button', { name: 'Undo' });
const redoKey = (): HTMLElement => screen.getByRole('button', { name: 'Redo' });
const stopKey = (): HTMLElement => screen.getByRole('button', { name: 'Stop' });
const closeKey = (): HTMLElement => screen.getByRole('button', { name: 'Close undo history' });
const panelClosed = (): boolean => screen.queryByRole('button', { name: 'Close undo history' }) === null;
const stepRow = (label: string): HTMLElement => screen.getByRole('button', { name: new RegExp(`^${label}`, 'u') });

/** Presses the menu key on a focused undo or redo key. */
const openByKeyboard = (key: HTMLElement): void => {
    act(() => key.focus());
    fireEvent.keyDown(key, { key: 'F10', shiftKey: true });
};

const pressEscape = (modifiers: { shiftKey?: boolean } = {}): void => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape', ...modifiers });
};

/** A keyboard press on a button arrives as a click that counts no press. */
const pressByKeyboard = (control: HTMLElement): void => {
    act(() => control.focus());
    fireEvent.click(control, { detail: 0 });
};

describe('undo history from the keyboard', () => {
    const globalShortcuts = vi.fn<(event: KeyboardEvent) => void>();

    beforeEach(() => {
        undoRecordingSettlementPort.setProvider(() => undefined);
        undoReplayPreparationPort.setProvider(() => null);
        workspaceStore.set(structuredClone(defaultWorkspaceState));
        clearUndoHistory();
        for (const label of ['First', 'Second']) {
            pushUndoEntry(
                label,
                () => undefined,
                () => undefined
            );
        }
        window.addEventListener('keydown', globalShortcuts);
    });

    afterEach(() => {
        window.removeEventListener('keydown', globalShortcuts);
        globalShortcuts.mockClear();
        clearUndoHistory();
        workspaceStore.set(structuredClone(defaultWorkspaceState));
    });

    it('opens and closes beside the keys from workspace truth, outside the window drag region', () => {
        renderBarWithPanel();
        expect(panelClosed()).toBe(true);

        act(() => toggleUndoHistory());

        const keys = screen.getByRole('group', { name: 'Undo/Redo' });
        expect(keys.parentElement).toContainElement(closeKey());
        expect(keys).not.toContainElement(closeKey());
        expect(closeKey().closest('[data-titlebar-no-drag]')).not.toBeNull();

        act(() => toggleUndoHistory());

        expect(panelClosed()).toBe(true);
    });

    it.each([
        { gesture: { key: 'F10', shiftKey: true }, name: 'Shift+F10' },
        { gesture: { key: 'ContextMenu' }, name: 'the menu key' },
    ])('moves focus to Close when $name opens the panel', async ({ gesture }) => {
        renderBarWithPanel();
        act(() => undoKey().focus());

        fireEvent.keyDown(undoKey(), gesture);

        await waitFor(() => expect(closeKey()).toHaveFocus());
    });

    it('moves focus to Close when the panel is already open', async () => {
        renderBarWithPanel();
        act(() => openUndoHistory());

        openByKeyboard(undoKey());

        await waitFor(() => expect(closeKey()).toHaveFocus());
    });

    it('closes on Escape, returns focus to the key it was opened from and keeps Escape from the shortcuts', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        globalShortcuts.mockClear();

        pressEscape();

        expect(panelClosed()).toBe(true);
        expect(undoKey()).toHaveFocus();
        expect(globalShortcuts).not.toHaveBeenCalled();
    });

    it('returns focus to Redo when the panel was opened from Redo', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        pressByKeyboard(stepRow('First'));
        await waitFor(() => expect(redoKey()).toBeEnabled());
        openByKeyboard(redoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());

        pressEscape();

        expect(redoKey()).toHaveFocus();
    });

    it('returns focus to the other key when the opening key can no longer take it', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        await act(async () => {
            await undo();
            await undo();
        });
        expect(undoKey()).toBeDisabled();

        pressEscape();

        expect(redoKey()).toHaveFocus();
    });

    it('returns focus to Stop when neither key can take it', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        act(() => clearUndoHistory());

        pressEscape();

        expect(stopKey()).toHaveFocus();
    });

    it('returns focus from the Close key pressed by keyboard', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());

        pressByKeyboard(closeKey());

        expect(panelClosed()).toBe(true);
        expect(undoKey()).toHaveFocus();
    });

    it('returns focus to Undo from a keyboard Close when the mouse opened the panel', () => {
        renderBarWithPanel();
        act(() => openUndoHistory());

        pressByKeyboard(closeKey());

        expect(panelClosed()).toBe(true);
        expect(undoKey()).toHaveFocus();
    });

    it('keeps focus on Close after the command palette that opened the panel has closed', async () => {
        render(
            <div role="toolbar" aria-label="Transport controls">
                <button type="button" aria-label="Stop" />
                <Keys />
                <button type="button" onClick={() => toggleCommandPalette()}>
                    Commands
                </button>
                <CommandPalette />
            </div>
        );
        const opener = screen.getByRole('button', { name: 'Commands' });
        act(() => opener.focus());
        fireEvent.click(opener);
        const search = screen.getByRole('combobox');
        await waitFor(() => expect(search).toHaveFocus());

        // The closing dialog announces the moment it hands focus back.
        const dialog = screen.getByRole('dialog');
        const handedBack = new Promise<void>((resolve) => {
            dialog.addEventListener('focusScope.autoFocusOnUnmount', () => resolve(), { once: true });
        });

        fireEvent.change(search, { target: { value: 'Toggle Undo History' } });
        fireEvent.keyDown(search, { key: 'Enter' });
        await act(() => handedBack);

        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        expect(closeKey()).toHaveFocus();
        pressEscape();
        expect(undoKey()).toHaveFocus();
    });

    it('leaves focus alone when the Close key is pressed by mouse', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());

        fireEvent.click(closeKey(), { detail: 1 });

        expect(panelClosed()).toBe(true);
        expect(undoKey()).not.toHaveFocus();
    });

    it('keeps focus on the chosen step as its row moves between the lists', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        pressByKeyboard(stepRow('First'));
        await waitFor(() => expect(redoKey()).toBeEnabled());
        const redoRow = stepRow('Second');

        pressByKeyboard(redoRow);

        await waitFor(() => expect(redoKey()).toBeDisabled());
        expect(redoRow).not.toBeInTheDocument();
        expect(stepRow('Second')).toHaveFocus();
    });

    it('keeps focus in the panel when the focused step is gone', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        act(() => stepRow('First').focus());

        act(() => clearUndoHistory());

        expect(closeKey()).toHaveFocus();
    });

    it('leaves a modified Escape to the shortcuts', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        globalShortcuts.mockClear();

        pressEscape({ shiftKey: true });

        expect(panelClosed()).toBe(false);
        expect(globalShortcuts).toHaveBeenCalledOnce();
    });

    it('takes Escape ahead of an open virtual keyboard', async () => {
        renderBarWithPanel();
        openByKeyboard(undoKey());
        await waitFor(() => expect(closeKey()).toHaveFocus());
        const rules: string[] = [];
        const classify = (event: KeyboardEvent): void => {
            rules.push(classifyKeydown(event, null));
        };
        window.addEventListener('keydown', classify, true);

        pressEscape();

        window.removeEventListener('keydown', classify, true);
        expect(rules).toEqual(['passthrough']);
    });

    it.each([
        {
            opening: 'right-click',
            open: () => {
                act(() => undoKey().focus());
                fireEvent.contextMenu(undoKey());
            },
        },
        {
            opening: 'the command',
            open: () => {
                act(() => undoKey().focus());
                act(() => toggleUndoHistory());
            },
        },
    ])('moves no focus and takes no Escape when opened by $opening', ({ open }) => {
        renderBarWithPanel();

        open();

        expect(undoKey()).toHaveFocus();
        act(() => closeKey().focus());
        pressEscape();
        expect(panelClosed()).toBe(false);
        expect(closeKey()).toHaveFocus();
    });
});
