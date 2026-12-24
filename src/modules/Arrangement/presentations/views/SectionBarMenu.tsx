import { type ReactElement, type RefObject } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { SECTION_COLORS } from '../../models/ColorPalette';

import { addSectionAt } from './addSectionAt';
import { rehearseSection, reorderSection, setSectionColor } from './sectionActions';

export type SectionBarMenuState =
    | { kind: 'empty'; x: number; y: number; beat: number }
    | { kind: 'section'; x: number; y: number; sectionId: string; fromKeyboard: boolean };

type SectionBarMenuProps = {
    menu: SectionBarMenuState;
    menuRef: RefObject<HTMLDivElement | null>;
    /** The section's place in the project's list, which is what Move Left and Right step through. */
    sectionIndex: number;
    sectionCount: number;
    onClose: () => void;
    onRename: (sectionId: string, fromKeyboard: boolean) => void;
    onDelete: (sectionId: string, fromKeyboard: boolean) => void;
};

export const SectionBarMenu = ({
    menu,
    menuRef,
    sectionIndex,
    sectionCount,
    onClose,
    onRename,
    onDelete,
}: SectionBarMenuProps): ReactElement => {
    useContextMenuDismiss(menuRef, onClose);

    const choose = (run: () => void): void => {
        run();
        onClose();
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={menu.x}
            y={menu.y}
            xClampOffset={140}
            yClampOffset={menu.kind === 'empty' ? 40 : 240}
            onClose={onClose}
            onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
            }}
            className="min-w-[140px] p-1"
            role="menu"
        >
            {menu.kind === 'empty' ? (
                <DawMenuButton onClick={() => choose(() => addSectionAt(menu.beat))}>Add Section</DawMenuButton>
            ) : (
                <>
                    <DawMenuButton onClick={() => choose(() => rehearseSection(menu.sectionId, false))}>
                        Play Section
                    </DawMenuButton>
                    <DawMenuButton onClick={() => choose(() => rehearseSection(menu.sectionId, true))}>
                        Loop Section
                    </DawMenuButton>
                    <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                    <DawMenuButton onClick={() => choose(() => onRename(menu.sectionId, menu.fromKeyboard))}>
                        Rename
                    </DawMenuButton>
                    <DawMenuMutedRow className="px-2">Color</DawMenuMutedRow>
                    <Row align="stretch" gap={1} className="px-2 pb-1">
                        {SECTION_COLORS.map((color) => (
                            <DawSwatchButton
                                key={color}
                                color={color}
                                onClick={() => choose(() => setSectionColor(menu.sectionId, color))}
                                aria-label={`Set color ${color}`}
                            />
                        ))}
                    </Row>
                    <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                    <DawMenuButton
                        disabled={sectionIndex === 0}
                        onClick={() => choose(() => reorderSection(menu.sectionId, 'left'))}
                    >
                        Move Left
                    </DawMenuButton>
                    <DawMenuButton
                        disabled={sectionIndex === sectionCount - 1}
                        onClick={() => choose(() => reorderSection(menu.sectionId, 'right'))}
                    >
                        Move Right
                    </DawMenuButton>
                    <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                    <DawMenuButton
                        tone="danger"
                        onClick={() => choose(() => onDelete(menu.sectionId, menu.fromKeyboard))}
                    >
                        Delete
                    </DawMenuButton>
                </>
            )}
        </DawContextMenuSurface>
    );
};
