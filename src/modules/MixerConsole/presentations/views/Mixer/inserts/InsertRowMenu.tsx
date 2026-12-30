import { Fragment, type ReactElement, type RefObject } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';

import { type StripMenuAnchor } from '../expandedChannelStrip/menuKeyboard';
import { MixerPopupOption, MixerPopupSeparator } from '../MixerPopupMenu';

export type InsertRowAction = {
    label: string;
    onSelect: () => void;
    disabled?: boolean;
    /** Takes the row away, so the focus has to go somewhere else. */
    removesRow?: boolean;
    /** Moves the row, which keeps the focus. */
    movesRow?: boolean;
};

type InsertRowMenuProps = {
    label: string;
    actions: readonly InsertRowAction[];
    position: StripMenuAnchor;
    menuRef: RefObject<HTMLDivElement | null>;
    onChoose: (action: InsertRowAction) => void;
    onClose: () => void;
};

/** A row's own menu. It opens in a portal, and its events must not reach the strip it came from. */
export const InsertRowMenu = ({
    label,
    actions,
    position,
    menuRef,
    onChoose,
    onClose,
}: InsertRowMenuProps): ReactElement => (
    <DawContextMenuSurface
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
            <Fragment key={action.label}>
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
