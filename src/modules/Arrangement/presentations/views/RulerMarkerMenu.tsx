import { type ReactElement, type SyntheticEvent, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';

import { addSectionAt } from './addSectionAt';
import { type RulerMarkerMenuState } from './useRulerMarkerFlags';

type RulerMarkerMenuProps = {
    menu: RulerMarkerMenuState;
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

export const RulerMarkerMenu = ({
    menu,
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
            xClampOffset={menu.kind === 'add' ? 140 : 180}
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
                <>
                    <DawMenuButton
                        onClick={() => {
                            onAdd(menu.beat);
                            onClose();
                        }}
                    >
                        Add Marker at Beat {Math.floor(menu.beat)}
                    </DawMenuButton>
                    <DawMenuButton
                        onClick={() => {
                            addSectionAt(menu.beat);
                            onClose();
                        }}
                    >
                        Add Section at Beat {Math.floor(menu.beat)}
                    </DawMenuButton>
                </>
            ) : (
                <>
                    <DawMenuButton
                        onClick={() => {
                            onRename(menu.markerId, menu.fromKeyboard);
                            onClose();
                        }}
                    >
                        Rename Marker
                    </DawMenuButton>
                    <DawMenuMutedRow className="px-2">Color</DawMenuMutedRow>
                    <Row align="stretch" gap={1} className="px-2 pb-1">
                        {MARKER_COLOR_PRESETS.map((color) => (
                            <DawSwatchButton
                                key={color}
                                color={color}
                                onClick={() => {
                                    onColor(menu.markerId, color);
                                    onClose();
                                }}
                                aria-label={`Set color ${color}`}
                            />
                        ))}
                    </Row>
                    <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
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
            )}
        </DawContextMenuSurface>
    );
};
