import { type KeyboardEvent, type ReactElement, type RefObject, useLayoutEffect, useState } from 'react';

import { createPortal } from 'react-dom';

import { Check } from 'lucide-react';

import { DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { MENU_ENTRY_CLASS_NAME, MENU_MARGIN_SLOT_CLASS_NAME, MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

import { getChordDisplayName, getChordEventName } from './chordLabel';
import {
    ADD_MENU_QUALITIES,
    ROOT_NAMES,
    getContextMenuQualities,
    type ChordContextMenu,
    type ChordQuality,
    type ChordTrackEvent,
} from './chordTrackModel';
import { useCloseOnFocusLeave } from './useCloseOnFocusLeave';

const optionClassName = (chosen: boolean): string => {
    const shape = 'rounded px-1.5 py-0.5 text-[11px] transition-colors';

    if (chosen) {
        return cn(shape, PICK_ONE_ROW_CLASS_NAMES.selected);
    }

    return cn(shape, PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME);
};

type ChordQualityOptionsProps = {
    event: ChordTrackEvent;
    pending: boolean;
    onPickQuality: (quality: ChordQuality) => void;
};

const ChordQualityOptions = ({ event, pending, onPickQuality }: ChordQualityOptionsProps): ReactElement => (
    <Row align="stretch" wrap gap={0.5} className="pl-[26px] pr-2 pb-1" aria-label="Quality" role="group">
        {getContextMenuQualities(event.quality).map((query) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={query}
                className={optionClassName(event.quality === query)}
                disabled={pending}
                onClick={() => onPickQuality(query)}
                aria-checked={event.quality === query}
                role="menuitemradio"
                tabIndex={-1}
            >
                {query}
            </Button>
        ))}
    </Row>
);

type ChordRootOptionsProps = {
    event: ChordTrackEvent;
    pending: boolean;
    onPickRoot: (root: number) => void;
};

const ChordRootOptions = ({ event, pending, onPickRoot }: ChordRootOptionsProps): ReactElement => (
    <Row align="stretch" wrap gap={0.5} className="pl-[26px] pr-2 pb-1" aria-label="Root" role="group">
        {ROOT_NAMES.map((name, idx) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={name}
                className={optionClassName(event.root === idx)}
                disabled={pending}
                onClick={() => onPickRoot(idx)}
                aria-checked={event.root === idx}
                role="menuitemradio"
                tabIndex={-1}
            >
                {name}
            </Button>
        ))}
    </Row>
);

type ChordEventMenuProps = {
    contextMenu: Extract<ChordContextMenu, { kind: 'chord' }>;
    pending: boolean;
    onPickQuality: (quality: ChordQuality) => void;
    onPickRoot: (root: number) => void;
    onDeleteChord: () => void;
};

const ChordEventMenu = ({
    contextMenu,
    pending,
    onPickQuality,
    onPickRoot,
    onDeleteChord,
}: ChordEventMenuProps): ReactElement => (
    <>
        <DawMenuMutedRow>{getChordEventName(contextMenu.event)}</DawMenuMutedRow>
        <DawMenuMutedRow>Quality</DawMenuMutedRow>
        <ChordQualityOptions event={contextMenu.event} pending={pending} onPickQuality={onPickQuality} />
        <DawMenuMutedRow>Root</DawMenuMutedRow>
        <ChordRootOptions event={contextMenu.event} pending={pending} onPickRoot={onPickRoot} />
        <DawMenuSeparator />
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={`${MENU_ENTRY_CLASS_NAME} flex w-full items-center text-destructive hover:bg-destructive/10`}
            disabled={pending}
            onClick={onDeleteChord}
            role="menuitem"
            tabIndex={-1}
        >
            Delete Chord
        </Button>
    </>
);

const TRACK_ACTION_CLASS = `${MENU_ENTRY_CLASS_NAME} flex w-full items-center text-popover-foreground hover:bg-accent hover:text-accent-foreground`;

type ChordEmptyMenuProps = {
    contextMenu: Extract<ChordContextMenu, { kind: 'empty' }>;
    pending: boolean;
    enabled: boolean;
    eventCount: number;
    onAddAtBeat: (beat: number, root: number, quality: ChordQuality) => void;
    onToggleEnabled: (byKey: boolean) => void;
    onClear: (byKey: boolean) => void;
};

const ChordEmptyMenu = ({
    contextMenu,
    pending,
    enabled,
    eventCount,
    onAddAtBeat,
    onToggleEnabled,
    onClear,
}: ChordEmptyMenuProps): ReactElement => (
    <>
        <DawMenuMutedRow>Beat {Math.floor(contextMenu.beat)}</DawMenuMutedRow>
        {ROOT_NAMES.slice(0, 7).map((name, rootIdx) => (
            <Button
                variant="bare"
                size="bare"
                type="button"
                key={name}
                className={TRACK_ACTION_CLASS}
                disabled={pending}
                onClick={() => onAddAtBeat(contextMenu.beat, rootIdx, 'major')}
                role="menuitem"
                tabIndex={-1}
            >
                Add {name}
            </Button>
        ))}
        <DawMenuSeparator />
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={TRACK_ACTION_CLASS}
            disabled={pending}
            onClick={(event) => onToggleEnabled(event.detail === 0)}
            role="menuitemcheckbox"
            aria-checked={enabled}
            tabIndex={-1}
        >
            <Check className={cn(MENU_MARGIN_SLOT_CLASS_NAME, !enabled && 'invisible')} aria-hidden="true" />
            Harmonic following
        </Button>
        <Button
            variant="bare"
            size="bare"
            type="button"
            className={TRACK_ACTION_CLASS}
            disabled={pending || eventCount === 0}
            onClick={(event) => onClear(event.detail === 0)}
            role="menuitem"
            tabIndex={-1}
        >
            Clear all chords
        </Button>
    </>
);

type MenuPoint = { x: number; y: number };

// The menu opens at the pointer and moves back only where it would run past the lower or right edge of the window.
const keepInsideWindow = (point: MenuPoint, size: { width: number; height: number }): MenuPoint => ({
    x: Math.max(0, Math.min(point.x, window.innerWidth - size.width)),
    y: Math.max(0, Math.min(point.y, window.innerHeight - size.height)),
});

export type ChordTrackMenuProps = {
    contextMenu: ChordContextMenu;
    pending: boolean;
    enabled: boolean;
    eventCount: number;
    onToggleEnabled: (byKey: boolean) => void;
    onClear: (byKey: boolean) => void;
    menuRef: RefObject<HTMLDivElement | null>;
    onFocusLeave: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
    onAddAtBeat: (beat: number, root: number, quality: ChordQuality) => void;
    onPickQuality: (quality: ChordQuality) => void;
    onPickRoot: (root: number) => void;
    onDeleteChord: () => void;
};

export const ChordTrackMenu = ({
    contextMenu,
    pending,
    menuRef,
    onKeyDown,
    onAddAtBeat,
    onPickQuality,
    onPickRoot,
    onDeleteChord,
    enabled,
    eventCount,
    onToggleEnabled,
    onClear,
    onFocusLeave,
}: ChordTrackMenuProps): ReactElement => {
    const handleBlur = useCloseOnFocusLeave({ surfaceRef: menuRef, pending, onLeave: onFocusLeave });
    const [placement, setPlacement] = useState<MenuPoint>({ x: contextMenu.x, y: contextMenu.y });

    // Measured before paint, so a menu that would run past the lower or right edge never shows there.
    useLayoutEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const { width, height } = menu.getBoundingClientRect();
        setPlacement(keepInsideWindow({ x: contextMenu.x, y: contextMenu.y }, { width, height }));
    }, [menuRef, contextMenu]);

    // The lane sits in a contain: strict ancestor, which would place a fixed menu from its corner: the body holds it.
    return createPortal(
        <div
            ref={menuRef}
            className={cn(
                'daw-floating-surface fixed z-50 w-max min-w-[140px] select-none [-webkit-touch-callout:none]',
                MENU_PANEL_CLASS_NAME
            )}
            style={{ left: placement.x, top: placement.y }}
            aria-label={
                contextMenu.kind === 'chord' ? `Chord actions for ${getChordEventName(contextMenu.event)}` : 'Add chord'
            }
            onKeyDown={onKeyDown}
            onBlur={handleBlur}
            role="menu"
            tabIndex={-1}
        >
            {contextMenu.kind === 'empty' ? (
                <ChordEmptyMenu
                    contextMenu={contextMenu}
                    pending={pending}
                    enabled={enabled}
                    eventCount={eventCount}
                    onAddAtBeat={onAddAtBeat}
                    onToggleEnabled={onToggleEnabled}
                    onClear={onClear}
                />
            ) : null}
            {contextMenu.kind === 'chord' ? (
                <ChordEventMenu
                    contextMenu={contextMenu}
                    pending={pending}
                    onPickQuality={onPickQuality}
                    onPickRoot={onPickRoot}
                    onDeleteChord={onDeleteChord}
                />
            ) : null}
        </div>,
        document.body
    );
};

// ── Chord picker popover ──────────────────────────────────────────────────

export const ChordPickerPopover = ({
    onPick,
    className,
}: {
    onPick: (root: number, quality: ChordQuality) => void;
    className?: string;
}): ReactElement => (
    <div
        className={cn(
            'daw-floating-surface absolute left-0 top-full z-50 mt-1 max-h-56 w-48 overflow-y-auto',
            MENU_PANEL_CLASS_NAME,
            className
        )}
        role="menu"
        aria-label="Choose a chord"
        // A press between the chords keeps the focus on the picker, which would else close.
        tabIndex={-1}
    >
        {ROOT_NAMES.map((name, rootIdx) => (
            <div key={name}>
                <div className="px-1.5 pt-1 pb-0.5 text-[11px] font-bold text-text-tertiary uppercase tracking-wider">
                    {name}
                </div>
                <Row align="stretch" wrap gap={0.5} className="px-1 pb-1">
                    {ADD_MENU_QUALITIES.map((quality) => (
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            key={`${name}-${quality}`}
                            className="rounded px-1.5 py-0.5 text-[11px] text-popover-foreground/80 hover:bg-accent hover:text-accent-foreground transition-colors"
                            onClick={() => onPick(rootIdx, quality)}
                        >
                            {getChordDisplayName(name, quality)}
                        </Button>
                    ))}
                </Row>
            </div>
        ))}
    </div>
);
