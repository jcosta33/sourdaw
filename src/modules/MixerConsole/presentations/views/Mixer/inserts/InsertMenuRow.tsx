import { type KeyboardEvent, type MouseEvent, type ReactElement, useEffect, useRef } from 'react';

import { InsertRow, type InsertRowProps } from '../../../components/Mixer/InsertRow';
import { useStripMenu } from '../expandedChannelStrip/useStripMenu';

import { type InsertRowAction, InsertRowMenu } from './InsertRowMenu';

type InsertMenuRowProps = Omit<InsertRowProps, 'onContextMenu' | 'onKeyDown'> & {
    actions: readonly InsertRowAction[];
    /** The row's place among its own kind; a change means its node may have moved. */
    order: number;
};

/** The row below a removed one takes the focus, else the row above, else the add button. */
function findFocusAfterRemoval(row: HTMLElement): HTMLElement | null {
    const section = row.closest('[data-inserts]');
    if (!section) {
        return null;
    }
    const rows = Array.from(section.querySelectorAll<HTMLElement>('[data-insert-row]'));
    const index = rows.indexOf(row);
    return rows[index + 1] ?? rows[index - 1] ?? section.querySelector<HTMLElement>('[data-insert-add]');
}

/** An insert row with its menu, opened by right-click, the context menu key or Shift+F10. */
export const InsertMenuRow = ({ actions, order, ...rowProps }: InsertMenuRowProps): ReactElement => {
    const menu = useStripMenu();
    const rowRef = useRef<HTMLElement | null>(null);
    const focusAfterMenuRef = useRef<HTMLElement | null>(null);
    const movedRef = useRef(false);
    const isMenuOpen = menu.position !== null;

    // The closing menu hands the focus back to its row first, so this has the last word.
    useEffect(
        () => () => {
            focusAfterMenuRef.current?.focus();
            focusAfterMenuRef.current = null;
        },
        [isMenuOpen]
    );

    // Reordering can move the focused node, which drops its focus.
    useEffect(() => {
        if (movedRef.current && document.activeElement === document.body) {
            rowRef.current?.focus();
        }
        movedRef.current = false;
    }, [order]);

    const handleContextMenu = (event: MouseEvent<HTMLButtonElement>): void => {
        rowRef.current = event.currentTarget;
        event.currentTarget.focus();
        menu.openAtPointer(event);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (menu.openFromKey(event)) {
            rowRef.current = event.currentTarget;
        }
    };

    const choose = (action: InsertRowAction): void => {
        if (action.removesRow && rowRef.current) {
            focusAfterMenuRef.current = findFocusAfterRemoval(rowRef.current);
        }
        movedRef.current = action.movesRow === true;
        action.onSelect();
        menu.close();
    };

    return (
        <>
            <InsertRow {...rowProps} onContextMenu={handleContextMenu} onKeyDown={handleKeyDown} />
            {menu.position ? (
                <InsertRowMenu
                    label={rowProps.label}
                    actions={actions}
                    position={menu.position}
                    menuRef={menu.menuRef}
                    onChoose={choose}
                    onClose={menu.close}
                />
            ) : null}
        </>
    );
};
