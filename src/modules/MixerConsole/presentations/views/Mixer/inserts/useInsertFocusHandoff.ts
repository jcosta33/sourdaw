import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { usePortalContainer } from '#/components/ui/portalContainer';

/** Whether the row, its menu or the popover it controls holds the focus. */
function holdsFocus(row: HTMLElement, menu: HTMLElement | null, ownerDoc: Document): boolean {
    const popupId = row.getAttribute('aria-controls');
    const popup = popupId === null ? null : ownerDoc.getElementById(popupId);
    return [row, menu, popup].some((owner) => owner?.contains(ownerDoc.activeElement) === true);
}

type LeavingRow = {
    rowId: string;
    menuRef: RefObject<HTMLDivElement | null>;
    ownerDoc: Document;
    removedByPointer: boolean;
};

/**
 * Who may take the focus of a leaving row. A removal asked for by pointer leaves it to the section,
 * so Space plays. Otherwise the rows after it come first, then those before it, then the add button.
 */
function readFocusHeirs({ rowId, menuRef, ownerDoc, removedByPointer }: LeavingRow): HTMLElement[] {
    const doc = menuRef.current?.ownerDocument ?? ownerDoc;
    const row = doc.querySelector<HTMLElement>(`[data-insert-row="${rowId}"]`);
    const section = row?.closest<HTMLElement>('[data-inserts]');
    if (!row || !section || !holdsFocus(row, menuRef.current, doc)) {
        return [];
    }
    if (removedByPointer) {
        return [section];
    }
    const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-insert-row]'));
    const index = rows.indexOf(row);
    const heirs = rows.slice(index + 1).concat(rows.slice(0, index).toReversed());
    const addButton = section.querySelector<HTMLElement>('[data-insert-add]');
    if (addButton) {
        heirs.push(addButton);
    }
    return heirs;
}

type InsertFocusHandoff = {
    /** Call with a removal the pointer asked for. The choice stands until that removal settles. */
    expectPointerRemoval: (removal: void | Promise<unknown>) => void;
};

/**
 * Hands the focus on when a row leaves while holding it, whoever removed it. A focus left on the page
 * itself would lose the musician's place in the strip.
 */
export function useInsertFocusHandoff(rowId: string, menuRef: RefObject<HTMLDivElement | null>): InsertFocusHandoff {
    const portalContainer = usePortalContainer();
    const ownerDoc = portalContainer?.ownerDocument ?? document;
    const heirsRef = useRef<HTMLElement[]>([]);
    const removedByPointerRef = useRef(false);
    const [settledRemovals, setSettledRemovals] = useState(0);

    // A row still here once its removal has settled was not removed, so the choice lapses.
    useEffect(() => {
        removedByPointerRef.current = false;
    }, [settledRemovals]);

    // A layout cleanup runs while the leaving row is still in the page and still holds the focus.
    useLayoutEffect(
        () => () => {
            heirsRef.current = readFocusHeirs({
                rowId,
                menuRef,
                ownerDoc,
                removedByPointer: removedByPointerRef.current,
            });
        },
        [rowId, menuRef, ownerDoc]
    );

    // By now every row leaving with this one is gone, so the first heir still in the page stays.
    useEffect(
        () => () => {
            heirsRef.current.find((heir) => heir.isConnected)?.focus();
        },
        []
    );

    const expectPointerRemoval = (removal: void | Promise<unknown>): void => {
        removedByPointerRef.current = true;
        void Promise.resolve(removal).finally(() => setSettledRemovals((count) => count + 1));
    };

    return { expectPointerRemoval };
}
