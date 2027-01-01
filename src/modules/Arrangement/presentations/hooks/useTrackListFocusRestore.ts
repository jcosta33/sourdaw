import { type FocusEvent, type RefObject, useLayoutEffect, useRef } from 'react';

import { focusLandmarkIfUnfocused } from '#/components/ui/dialog';

// A NUL cannot occur in a track id, so the joined key stays unambiguous.
const ROW_ID_SEPARATOR = '\u0000';

/**
 * A menu or confirmation dialog portaled out of the grid: focus parked there
 * still belongs to the row's flow, so the remembered row is kept.
 */
function isInPortaledOverlay(element: Element): boolean {
    return element.closest('[role="menu"], [role="dialog"]') !== null;
}

/**
 * Where focus goes once the focused row is gone: the first row after it in the
 * previous order that survives, else the nearest surviving row before it.
 */
export function getNeighbourRowId(
    previousIds: readonly string[],
    removedId: string,
    currentIds: readonly string[]
): string | null {
    const removedIndex = previousIds.indexOf(removedId);
    if (removedIndex < 0) {
        return currentIds[0] ?? null;
    }
    const surviving = (id: string): boolean => currentIds.includes(id);
    const after = previousIds.slice(removedIndex + 1).find(surviving);
    if (after !== undefined) {
        return after;
    }
    return previousIds.slice(0, removedIndex).findLast(surviving) ?? null;
}

/**
 * Focus is adrift on the body, or still on the row's own context menu, which
 * closes with its row and could only hand focus back to an element that is gone.
 */
function isFocusAdrift(active: Element | null): boolean {
    return active === null || active === document.body || active.closest('[role="menu"]') !== null;
}

function isFocusAdriftOrOnLandmark(active: Element | null): boolean {
    return (
        active === null ||
        active === document.body ||
        !active.isConnected ||
        active.hasAttribute('data-focus-landmark')
    );
}

export function getDrawnRowIds(grid: Element): string[] {
    return Array.from(grid.children).flatMap((child) => {
        if (!(child instanceof HTMLElement)) {
            return [];
        }
        const trackId = child.getAttribute('data-track-id');
        return trackId !== null ? [trackId] : [];
    });
}

export function getDrawnRow(grid: Element, trackId: string): HTMLElement | undefined {
    return Array.from(grid.children).find(
        (child): child is HTMLElement => child instanceof HTMLElement && child.getAttribute('data-track-id') === trackId
    );
}

/**
 * Restores focus after keyboard-triggered track deletion commits: moves focus
 * to the workspace landmark when the track list unmounted and focus is adrift,
 * or to the surviving neighbour row (or grid) when the list remains mounted.
 */
export function restoreTrackListFocusAfterKeyboardRemoval(
    grid: HTMLElement | null,
    trackId: string,
    previousRowIds: readonly string[]
): void {
    requestAnimationFrame(() => {
        if (!grid || !grid.isConnected) {
            focusLandmarkIfUnfocused();
            return;
        }
        const currentRowIds = getDrawnRowIds(grid);
        if (currentRowIds.includes(trackId)) {
            return;
        }
        if (!isFocusAdriftOrOnLandmark(document.activeElement)) {
            return;
        }
        const neighbourId = getNeighbourRowId(previousRowIds, trackId, currentRowIds);
        if (neighbourId === null) {
            grid.focus({ preventScroll: true });
            return;
        }
        (getDrawnRow(grid, neighbourId) ?? grid).focus({ preventScroll: true });
    });
}

type FocusRestoreHandlers = {
    onFocus: (event: FocusEvent<HTMLDivElement>) => void;
    onBlur: (event: FocusEvent<HTMLDivElement>) => void;
};

/**
 * Keeps keyboard focus in the track list when the focused row leaves it:
 * remembers the focused row, and once that row is no longer drawn moves focus
 * to its surviving neighbour, else to the grid.
 */
export function useTrackListFocusRestore(
    gridRef: RefObject<HTMLDivElement | null>,
    drawnRowIds: readonly string[]
): FocusRestoreHandlers {
    const focusedRowIdRef = useRef<string | null>(null);
    const previousRowIdsRef = useRef<string[]>([]);
    const rowIdsKey = drawnRowIds.join(ROW_ID_SEPARATOR);

    // A row that removes itself (Delete Track, Hide Track) takes focus with it
    // and leaves it on the body, so focus moves to the neighbour that took its
    // place, else to the grid itself when no row is left.
    useLayoutEffect(() => {
        const rowIds = rowIdsKey === '' ? [] : rowIdsKey.split(ROW_ID_SEPARATOR);
        const previousIds = previousRowIdsRef.current;
        previousRowIdsRef.current = rowIds;
        const focusedId = focusedRowIdRef.current;
        if (focusedId === null || rowIds.includes(focusedId)) {
            return;
        }
        focusedRowIdRef.current = null;
        const grid = gridRef.current;
        if (!grid || !isFocusAdrift(document.activeElement)) {
            return;
        }
        const neighbourId = getNeighbourRowId(previousIds, focusedId, rowIds);
        if (neighbourId === null) {
            grid.focus();
            return;
        }
        (getDrawnRow(grid, neighbourId) ?? grid).focus();
    }, [gridRef, rowIdsKey]);

    const handleRowFocus = (event: FocusEvent<HTMLDivElement>): void => {
        // A portaled menu's focus bubbles through React to here; it is not a row.
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
            return;
        }
        const row = event.target instanceof Element ? event.target.closest('[data-track-id]') : null;
        focusedRowIdRef.current = row?.getAttribute('data-track-id') ?? null;
    };

    // Focus that leaves the list for the page (or any other control) is no
    // longer the list's to restore. Moving into the row's portaled menu or dialog keeps it.
    const handleRowBlur = (event: FocusEvent<HTMLDivElement>): void => {
        const grid = event.currentTarget;
        if (!(event.target instanceof Node) || !grid.contains(event.target)) {
            return;
        }
        const next = event.relatedTarget;
        if (next instanceof Element && (grid.contains(next) || isInPortaledOverlay(next))) {
            return;
        }
        // Chromium fires blur (relatedTarget null) on a focused element as it is
        // removed from the DOM, before React's layout effect runs. Wait a
        // microtask: a removed row is disconnected by then and the restore
        // effect has already used the ref; a row that merely lost focus is not.
        const row = event.target instanceof Element ? event.target.closest('[data-track-id]') : null;
        queueMicrotask(() => {
            const active = document.activeElement;
            if (row?.isConnected && !(active && (grid.contains(active) || isInPortaledOverlay(active)))) {
                focusedRowIdRef.current = null;
            }
        });
    };

    return { onFocus: handleRowFocus, onBlur: handleRowBlur };
}
