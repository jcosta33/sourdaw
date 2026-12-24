import { type ReactElement, type SyntheticEvent, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { resolveMarkerColorName } from '#/utils/markerColorPalette';
import { cn } from '#/utils/Styles/cn';
import { SURFACE_FOCUS_CLASS_NAME } from '#/utils/UI/focusOutline';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';

import { addSectionAt } from './addSectionAt';
import { isDefaultMarkerColor } from './rulerFlagLayout';
import { type RulerMarkerMenuState } from './useRulerMarkerFlags';

/**
 * One neutral swatch, which writes a new marker's colour, and one for each colour that tints a flag.
 * The other colours a marker gets unasked look neutral on the ruler, so none of them is offered.
 */
const MARKER_SWATCHES = [
    { label: 'Default', ink: 'var(--color-text-secondary)', color: MARKER_COLOR_PRESETS[0] },
    ...MARKER_COLOR_PRESETS.filter((color) => !isDefaultMarkerColor(color)).map((color) => ({
        label: `Set color ${resolveMarkerColorName(color)}`,
        ink: color,
        color,
    })),
];

/** Whether two marker colours show as the same flag. */
const isSameMarkerLook = (first: string, second: string): boolean =>
    first === second || (isDefaultMarkerColor(first) && isDefaultMarkerColor(second));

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
            className={cn('min-w-[140px] p-1', SURFACE_FOCUS_CLASS_NAME)}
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
                        {MARKER_SWATCHES.map(({ label, ink, color }) => {
                            const isChosen = markerColor !== undefined && isSameMarkerLook(markerColor, color);
                            return (
                                <DawSwatchButton
                                    key={color}
                                    color={ink}
                                    active={isChosen}
                                    onClick={() => {
                                        // Picking what the flag already shows writes nothing.
                                        if (!isChosen) {
                                            onColor(menu.markerId, color);
                                        }
                                        onClose();
                                    }}
                                    aria-label={label}
                                />
                            );
                        })}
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
