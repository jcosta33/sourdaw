import { type ReactElement, type SyntheticEvent, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { addSectionAt } from './addSectionAt';
import { MarkerColorRow } from './MarkerColorRow';
import { type RulerMarkerMenuState } from './useRulerMarkerFlags';

type RulerMarkerMenuProps = {
    menu: RulerMarkerMenuState;
    /** The colour of the marker the menu is for; absent in the add menu. */
    markerColor: string | undefined;
    onClose: () => void;
    onAdd: (beat: number) => void;
    onRename: (markerId: string, fromKeyboard: boolean) => void;
    onColor: (markerId: string, color: string) => void;
    onDelete: (markerId: string, fromKeyboard: boolean) => void;
};

/** The menu is portalled out, but React still bubbles its events to the ruler. */
const keepFromRuler = (event: SyntheticEvent): void => {
    event.stopPropagation();
};

type AddItemsProps = Pick<RulerMarkerMenuProps, 'onAdd' | 'onClose'> & { beat: number };

const AddItems = ({ beat, onAdd, onClose }: AddItemsProps): ReactElement => (
    <>
        <DawMenuButton
            onClick={() => {
                onAdd(beat);
                onClose();
            }}
        >
            Add Marker at Beat {Math.floor(beat)}
        </DawMenuButton>
        <DawMenuButton
            onClick={() => {
                addSectionAt(beat);
                onClose();
            }}
        >
            Add Section at Beat {Math.floor(beat)}
        </DawMenuButton>
    </>
);

type MarkerItemsProps = Pick<RulerMarkerMenuProps, 'markerColor' | 'onClose' | 'onRename' | 'onColor' | 'onDelete'> & {
    menu: Extract<RulerMarkerMenuState, { kind: 'marker' }>;
};

const MarkerItems = ({ menu, markerColor, onClose, onRename, onColor, onDelete }: MarkerItemsProps): ReactElement => (
    <>
        <DawMenuButton
            onClick={() => {
                onRename(menu.markerId, menu.fromKeyboard);
                onClose();
            }}
        >
            Rename Marker…
        </DawMenuButton>
        <DawMenuMutedRow>Color</DawMenuMutedRow>
        <MarkerColorRow markerColor={markerColor} onPick={(color) => onColor(menu.markerId, color)} onClose={onClose} />
        <DawMenuSeparator />
        <DawMenuButton
            tone="danger"
            onClick={() => {
                onDelete(menu.markerId, menu.fromKeyboard);
                onClose();
            }}
        >
            Delete Marker
        </DawMenuButton>
    </>
);

export const RulerMarkerMenu = ({
    menu,
    markerColor,
    onClose,
    onAdd,
    onRename,
    onColor,
    onDelete,
}: RulerMarkerMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);

    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={menu.x}
            y={menu.y}
            xClampOffset={menu.kind === 'add' ? 200 : 220}
            yClampOffset={menu.kind === 'add' ? 70 : 120}
            onClose={onClose}
            onPointerDown={keepFromRuler}
            onMouseDown={keepFromRuler}
            onDoubleClick={keepFromRuler}
            onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
            }}
            className="min-w-[140px] p-1"
            role="menu"
        >
            {menu.kind === 'add' ? (
                <AddItems beat={menu.beat} onAdd={onAdd} onClose={onClose} />
            ) : (
                <MarkerItems
                    menu={menu}
                    markerColor={markerColor}
                    onClose={onClose}
                    onRename={onRename}
                    onColor={onColor}
                    onDelete={onDelete}
                />
            )}
        </DawContextMenuSurface>
    );
};
