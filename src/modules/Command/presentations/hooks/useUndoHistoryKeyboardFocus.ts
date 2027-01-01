import { type FocusEvent, type KeyboardEvent, type MouseEvent, useEffect, useRef } from 'react';

import { useStore } from '#/infra/store/useStore';
import { undoHistoryFocusRequestStore } from '#/modules/WorkspaceShell/stores';
import {
    clearUndoHistoryFocusRequest,
    closeUndoHistory,
    focusUndoHistoryOpener,
} from '#/modules/WorkspaceShell/useCases';

function isPlainEscape(event: KeyboardEvent): boolean {
    return event.key === 'Escape' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
}

function moveStepFocus(panel: HTMLElement | null, direction: 1 | -1): boolean {
    if (!panel) {
        return false;
    }

    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-step-target] button'));
    if (buttons.length === 0) {
        return false;
    }

    const active = document.activeElement;
    const currentIndex = buttons.findIndex((button) => button === active);

    let nextIndex: number;
    if (currentIndex === -1) {
        nextIndex = direction === 1 ? 0 : buttons.length - 1;
    } else {
        nextIndex = (currentIndex + direction + buttons.length) % buttons.length;
    }

    buttons[nextIndex]?.focus();
    return true;
}

/**
 * The focus the undo history keeps once the keyboard has opened it: it starts on Close, stays in the panel
 * as step rows move between the lists, and Escape or Close hands it back to the key that opened the panel.
 * Opened any other way, the panel moves no focus and takes no Escape; a Close pressed by keyboard still
 * hands focus to the Undo key.
 */
export const useUndoHistoryKeyboardFocus = (steps: unknown) => {
    const { openedFrom } = useStore(undoHistoryFocusRequestStore, { openedFrom: null });
    const panelRef = useRef<HTMLElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const openerRef = useRef<'undo' | 'redo' | null>(null);
    const focusedStepRef = useRef<string | null>(null);

    useEffect(() => {
        if (openedFrom === null) {
            return;
        }
        openerRef.current = openedFrom;
        // Tells an open virtual keyboard, which reads Escape first, that this panel takes it.
        panelRef.current?.setAttribute('data-owns-escape', '');
        closeRef.current?.focus();
        clearUndoHistoryFocusRequest();
    }, [openedFrom]);

    // Stepping moves a row to the other list, which mounts it anew and drops its focus to the page.
    useEffect(() => {
        const focusedStep = focusedStepRef.current;
        if (focusedStep === null || openerRef.current === null || document.activeElement !== document.body) {
            return;
        }
        const rows = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('[data-step-target]') ?? []);
        const row = rows.find((candidate) => candidate.dataset.stepTarget === focusedStep);
        const target = row?.querySelector('button') ?? closeRef.current;
        target?.focus();
    }, [steps]);

    const handleFocus = (event: FocusEvent): void => {
        const row = event.target.closest<HTMLElement>('[data-step-target]');
        focusedStepRef.current = row?.dataset.stepTarget ?? null;
    };

    // A row removed by a step reports no blur, so this runs only when focus is moved on purpose.
    const handleBlur = (): void => {
        focusedStepRef.current = null;
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Delete' || event.key === 'Backspace') {
            event.stopPropagation();
            return;
        }

        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const direction = event.key === 'ArrowDown' ? 1 : -1;
            if (moveStepFocus(panelRef.current, direction)) {
                event.preventDefault();
            }
            return;
        }

        const opener = openerRef.current;
        if (!isPlainEscape(event) || opener === null) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        closeUndoHistory();
        focusUndoHistoryOpener(opener);
    };

    const handleClose = (event: MouseEvent): void => {
        const opener = openerRef.current;
        closeUndoHistory();
        // A click from the keyboard reports no press count.
        if (event.detail === 0) {
            focusUndoHistoryOpener(opener ?? 'undo');
        }
    };

    return { panelRef, closeRef, handleFocus, handleBlur, handleKeyDown, handleClose };
};
