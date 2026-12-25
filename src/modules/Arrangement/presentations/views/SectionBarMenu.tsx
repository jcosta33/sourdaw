import { type ReactElement, type RefObject } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { cn } from '#/utils/Styles/cn';
import { SURFACE_FOCUS_CLASS_NAME } from '#/utils/UI/focusOutline';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { SECTION_COLORS } from '../../models/ColorPalette';
import { resolveSectionReorderPair } from '../../models/MarkerSectionBeats';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';

import { addSectionAt } from './addSectionAt';
import { rehearseSection, reorderSection, setSectionColor } from './sectionActions';

const SECTION_COLOR_NAMES: Record<(typeof SECTION_COLORS)[number], string> = {
    'oklch(0.38 0.08 260)': 'blue',
    'oklch(0.38 0.08 150)': 'sage',
    'oklch(0.38 0.08 30)': 'coral',
    'oklch(0.38 0.08 330)': 'rose',
    'oklch(0.38 0.08 200)': 'teal',
    'oklch(0.38 0.08 80)': 'amber',
};

type SectionColorSwatchesProps = {
    /** The colour the section shows, whether stored or given by its place. */
    shownColor: string | undefined;
    onPick: (color: string) => void;
    onClose: () => void;
};

const SectionColorSwatches = ({ shownColor, onPick, onClose }: SectionColorSwatchesProps): ReactElement => (
    <Row align="stretch" gap={1} className="px-2 pb-1">
        {SECTION_COLORS.map((color) => (
            <DawSwatchButton
                key={color}
                color={color}
                active={color === shownColor}
                onClick={() => {
                    // Picking what the section already shows writes nothing.
                    if (color !== shownColor) {
                        onPick(color);
                    }
                    onClose();
                }}
                aria-label={`Set color ${SECTION_COLOR_NAMES[color]}`}
            />
        ))}
    </Row>
);

export type SectionBarMenuState =
    | { kind: 'empty'; x: number; y: number; beat: number }
    | { kind: 'section'; x: number; y: number; sectionId: string; fromKeyboard: boolean };

type SectionBarMenuProps = {
    menu: SectionBarMenuState;
    menuRef: RefObject<HTMLDivElement | null>;
    /** Unread: `timelineDarkLines.spec.tsx`, which may not be edited yet, still passes these two. */
    sectionIndex?: number;
    sectionCount?: number;
    shownColor: string | undefined;
    onClose: () => void;
    onRename: (sectionId: string, fromKeyboard: boolean) => void;
    onDelete: (sectionId: string, fromKeyboard: boolean) => void;
};

export const SectionBarMenu = ({
    menu,
    menuRef,
    shownColor,
    onClose,
    onRename,
    onDelete,
}: SectionBarMenuProps): ReactElement => {
    const { sections } = useStore(markerStore, defaultMarkerStoreState);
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
            className={cn('min-w-[140px] p-1', SURFACE_FOCUS_CLASS_NAME)}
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
                    <SectionColorSwatches
                        shownColor={shownColor}
                        onPick={(color) => setSectionColor(menu.sectionId, color)}
                        onClose={onClose}
                    />
                    <DawMenuSeparator className="mx-1 my-0.5 border-border/50" />
                    <DawMenuButton
                        disabled={resolveSectionReorderPair(sections, menu.sectionId, 'left') === null}
                        onClick={() => choose(() => reorderSection(menu.sectionId, 'left'))}
                    >
                        Move Left
                    </DawMenuButton>
                    <DawMenuButton
                        disabled={resolveSectionReorderPair(sections, menu.sectionId, 'right') === null}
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
