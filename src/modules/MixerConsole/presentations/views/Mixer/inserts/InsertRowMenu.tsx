import { Fragment, type ReactElement, type RefObject } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';

import { type StripMenuAnchor } from '../expandedChannelStrip/menuKeyboard';
import { MixerPopupOption, MixerPopupSeparator } from '../MixerPopupMenu';

export type InsertRowAction = {
    /** Stays put while the label changes, so the entry keeps its node and its focus. */
    id: string;
    label: string;
    onSelect: () => void | Promise<unknown>;
    disabled?: boolean;
    /** Takes the row away: set apart and marked as a danger. */
    removesRow?: boolean;
    /** Moves the row: the menu closes once the move is done. */
    movesRow?: boolean;
};

type InsertRowMenuProps = {
    id: string;
    label: string;
    actions: readonly InsertRowAction[];
    position: StripMenuAnchor;
    menuRef: RefObject<HTMLDivElement | null>;
    onChoose: (action: InsertRowAction) => void;
    onClose: () => void;
};

/** A row's own menu. It opens in a portal, and its events must not reach the strip it came from. */
export const InsertRowMenu = ({
    id,
    label,
    actions,
    position,
    menuRef,
    onChoose,
    onClose,
}: InsertRowMenuProps): ReactElement => (
    <DawContextMenuSurface
        id={id}
        ref={menuRef}
        x={position.x}
        y={position.y}
        anchorY="auto"
        onClose={onClose}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
        }}
        className="min-w-[160px]"
        aria-label={`${label} actions`}
    >
        {actions.map((action) => (
            <Fragment key={action.id}>
                {action.removesRow ? <MixerPopupSeparator /> : null}
                <MixerPopupOption
                    role="menuitem"
                    tone={action.removesRow ? 'danger' : 'default'}
                    disabled={action.disabled}
                    onClick={() => onChoose(action)}
                >
                    {action.label}
                </MixerPopupOption>
            </Fragment>
        ))}
    </DawContextMenuSurface>
);
