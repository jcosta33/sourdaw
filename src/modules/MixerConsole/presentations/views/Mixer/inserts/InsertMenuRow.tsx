import { type KeyboardEvent, type MouseEvent, type ReactElement, useId } from 'react';

import { InsertRow, type InsertRowProps } from '../../../components/Mixer/InsertRow';
import { isRemoveKey, type StripMenuAnchor } from '../expandedChannelStrip/menuKeyboard';
import { useStripMenu } from '../expandedChannelStrip/useStripMenu';

import { type InsertRowAction, InsertRowMenu } from './InsertRowMenu';
import { useInsertFocusHandoff } from './useInsertFocusHandoff';

type InsertMenuRowProps = Omit<InsertRowProps, 'onContextMenu' | 'onKeyDown' | 'title'> & {
    title: string;
    actions: readonly InsertRowAction[];
};

/**
 * An insert row with its menu, opened by right-click, the context menu key or Shift+F10. Delete and
 * Backspace on the row do what the menu's Remove does.
 */
export const InsertMenuRow = ({ title, actions, ...rowProps }: InsertMenuRowProps): ReactElement => {
    const menu = useStripMenu();
    const rowId = useId();
    const menuId = useId();
    const { position } = menu;
    const isMenuOpen = position !== null;
    const { expectPointerRemoval } = useInsertFocusHandoff(rowId, menu.menuRef);

    // While its menu is open the row names it. The shortcut layer reads that to know the focus
    // coming back belongs to the pointer press that opened the menu, so Space plays again.
    const expanded = isMenuOpen ? true : rowProps['aria-expanded'];
    const controls = isMenuOpen ? menuId : rowProps['aria-controls'];

    const handleContextMenu = (event: MouseEvent<HTMLButtonElement>): void => {
        event.currentTarget.focus();
        menu.openAtPointer(event);
    };

    // The row keeps the key even with nothing to remove, or the app's Delete would take the selected clips.
    // A held key only counts once: the focus moves on, and the repeats would empty the chain.
    const removeFromKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        const removal = actions.find((action) => action.removesRow);
        if (removal && !removal.disabled && !event.repeat) {
            void removal.onSelect();
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
        if (isRemoveKey(event)) {
            removeFromKey(event);
            return;
        }
        menu.openFromKey(event);
    };

    const choose = (action: InsertRowAction, { keyboardOpen }: StripMenuAnchor): void => {
        const done = action.onSelect();
        if (action.removesRow && !keyboardOpen) {
            expectPointerRemoval(done);
        }
        if (action.movesRow) {
            // A moved node drops the focus it holds, so the menu keeps it until the row is in place.
            void Promise.resolve(done).finally(menu.close);
        } else {
            menu.close();
        }
    };

    return (
        <>
            <InsertRow
                {...rowProps}
                data-insert-row={rowId}
                title={`${title}, right-click for more actions`}
                aria-keyshortcuts="Shift+F10 Delete Backspace"
                aria-expanded={expanded}
                aria-controls={controls}
                onContextMenu={handleContextMenu}
                onKeyDown={handleKeyDown}
            />
            {position ? (
                <InsertRowMenu
                    id={menuId}
                    label={rowProps.label}
                    actions={actions}
                    position={position}
                    menuRef={menu.menuRef}
                    onChoose={(action) => choose(action, position)}
                    onClose={menu.close}
                />
            ) : null}
        </>
    );
};
