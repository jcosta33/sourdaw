import { type KeyboardEvent, type ReactElement, type RefObject } from 'react';

import { Check } from 'lucide-react';
import { createPortal } from 'react-dom';

import { menuPositionStyle } from '#/components/daw/DawContextMenuSurface';
import { DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';
import {
    MENU_ENTRY_CLASS_NAME,
    MENU_ENTRY_TONE_CLASS_NAME,
    MENU_MARGIN_SLOT_CLASS_NAME,
    MENU_PANEL_CLASS_NAME,
} from '#/utils/Styles/menuShape';

import { getChordDisplayName, getChordEventName, getShownRootNames } from './chordLabel';
import {
    ADD_MENU_QUALITIES,
    getContextMenuQualities,
    type ChordContextMenu,
    type ChordQuality,
    type ChordTrackEvent,
} from './chordTrackModel';
import { useCloseOnFocusLeave } from './useCloseOnFocusLeave';

const PITCH_CLASSES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

const optionClassName = (chosen: boolean): string => {
    const shape = 'rounded px-1.5 py-0.5 text-[11px] transition-colors daw-key-quiet disabled:opacity-100';

    if (chosen) {
        return cn(shape, PICK_ONE_ROW_CLASS_NAMES.selected, 'daw-quiet-chosen');
    }

    return cn(shape, PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME);
};

const OPTION_GROUP_CLASS_NAME = cn('ml-[26px] mr-2 mb-1 grid gap-0.5', KEY_GROUP_LINE_CLASS_NAME);

type ChordQualityOptionsProps = {
    event: ChordTrackEvent;
    pending: boolean;
    onPickQuality: (quality: ChordQuality) => void;
};

const ChordQualityOptions = ({ event, pending, onPickQuality }: ChordQualityOptionsProps): ReactElement => (
    <div className={cn(OPTION_GROUP_CLASS_NAME, 'grid-cols-4')} aria-label="Quality" role="group">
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
    </div>
);

type ChordRootOptionsProps = {
    event: ChordTrackEvent;
    pending: boolean;
    useFlats: boolean;
    onPickRoot: (root: number) => void;
};

const ChordRootOptions = ({ event, pending, useFlats, onPickRoot }: ChordRootOptionsProps): ReactElement => {
    const noteNames = getShownRootNames(useFlats);

    return (
        <div className={cn(OPTION_GROUP_CLASS_NAME, 'grid-cols-6')} aria-label="Root" role="group">
            {PITCH_CLASSES.map((root) => (
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    key={root}
                    className={optionClassName(event.root === root)}
                    disabled={pending}
                    onClick={() => onPickRoot(root)}
                    aria-checked={event.root === root}
                    role="menuitemradio"
                    tabIndex={-1}
                >
                    {noteNames[root] ?? 'C'}
                </Button>
            ))}
        </div>
    );
};

type ChordEventMenuProps = {
    contextMenu: Extract<ChordContextMenu, { kind: 'chord' }>;
    pending: boolean;
    useFlats: boolean;
    onPickQuality: (quality: ChordQuality) => void;
    onPickRoot: (root: number) => void;
    onDeleteChord: () => void;
};

const ChordEventMenu = ({
    contextMenu,
    pending,
    useFlats,
    onPickQuality,
    onPickRoot,
    onDeleteChord,
}: ChordEventMenuProps): ReactElement => (
    <>
        <DawMenuMutedRow>{getChordEventName(contextMenu.event, useFlats)}</DawMenuMutedRow>
        <DawMenuMutedRow>Quality</DawMenuMutedRow>
        <ChordQualityOptions event={contextMenu.event} pending={pending} onPickQuality={onPickQuality} />
        <DawMenuMutedRow>Root</DawMenuMutedRow>
        <ChordRootOptions event={contextMenu.event} pending={pending} useFlats={useFlats} onPickRoot={onPickRoot} />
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

const TRACK_ROW_CLASS = `${MENU_ENTRY_CLASS_NAME} flex w-full items-center hover:bg-accent`;
const TRACK_ACTION_CLASS = `${TRACK_ROW_CLASS} ${MENU_ENTRY_TONE_CLASS_NAME}`;
const TRACK_CHECKED_CLASS = 'daw-key-quiet daw-quiet-chosen text-text-primary';

type ChordEmptyMenuProps = {
    contextMenu: Extract<ChordContextMenu, { kind: 'empty' }>;
    pending: boolean;
    enabled: boolean;
    eventCount: number;
    useFlats: boolean;
    onAddAtBeat: (beat: number, root: number, quality: ChordQuality) => void;
    onToggleEnabled: (byKey: boolean) => void;
    onClear: (byKey: boolean) => void;
};

const ChordEmptyMenu = ({
    contextMenu,
    pending,
    enabled,
    eventCount,
    useFlats,
    onAddAtBeat,
    onToggleEnabled,
    onClear,
}: ChordEmptyMenuProps): ReactElement => {
    const noteNames = getShownRootNames(useFlats);

    return (
        <>
            <DawMenuMutedRow>Beat {Math.floor(contextMenu.beat)}</DawMenuMutedRow>
            {PITCH_CLASSES.map((root) => (
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    key={root}
                    className={TRACK_ACTION_CLASS}
                    disabled={pending}
                    onClick={() => onAddAtBeat(contextMenu.beat, root, 'major')}
                    role="menuitem"
                    tabIndex={-1}
                >
                    Add {noteNames[root] ?? 'C'}
                </Button>
            ))}
            <DawMenuSeparator />
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(TRACK_ROW_CLASS, enabled ? TRACK_CHECKED_CLASS : MENU_ENTRY_TONE_CLASS_NAME)}
                disabled={pending}
                onClick={(event) => onToggleEnabled(event.detail === 0)}
                role="menuitemcheckbox"
                aria-checked={enabled}
                tabIndex={-1}
            >
                <Check className={cn(MENU_MARGIN_SLOT_CLASS_NAME, !enabled && 'invisible')} aria-hidden="true" />
                Harmonic Following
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
                Clear All Chords
            </Button>
        </>
    );
};

export type ChordTrackMenuProps = {
    contextMenu: ChordContextMenu;
    pending: boolean;
    useFlats: boolean;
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
    useFlats,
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

    // Uses createPortal + menuPositionStyle directly (escaping #main-content's contain: content and overflow: hidden):
    // DawContextMenuSurface's unconditional unmount focus-return and blur close conflict with our focus, pending, and Tab contracts.
    return createPortal(
        <div
            ref={menuRef}
            className={cn(
                'daw-floating-surface fixed z-50 min-w-[140px] select-none [-webkit-touch-callout:none] max-w-[calc(100vw-16px)]',
                contextMenu.kind === 'chord' && 'w-60',
                MENU_PANEL_CLASS_NAME
            )}
            style={menuPositionStyle({
                x: contextMenu.x,
                y: contextMenu.y,
                // The chord menu's `w-60` and the 8px it keeps from the window's edge.
                xClampOffset: contextMenu.kind === 'chord' ? 248 : 200,
                yClampOffset: contextMenu.kind === 'empty' ? 400 : 240,
                anchorY: 'auto',
            })}
            aria-label={
                contextMenu.kind === 'chord'
                    ? `Chord actions for ${getChordEventName(contextMenu.event, useFlats)}`
                    : 'Add chord'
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
                    useFlats={useFlats}
                    onAddAtBeat={onAddAtBeat}
                    onToggleEnabled={onToggleEnabled}
                    onClear={onClear}
                />
            ) : null}
            {contextMenu.kind === 'chord' ? (
                <ChordEventMenu
                    contextMenu={contextMenu}
                    pending={pending}
                    useFlats={useFlats}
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
    useFlats,
    onPick,
    className,
}: {
    useFlats: boolean;
    onPick: (root: number, quality: ChordQuality) => void;
    className?: string;
}): ReactElement => {
    const noteNames = getShownRootNames(useFlats);

    return (
        <div
            className={cn(
                'daw-floating-surface absolute left-0 top-full z-50 mt-1 flex max-h-[calc(100dvh-16px)] w-80 flex-col gap-0.5 overflow-y-auto',
                MENU_PANEL_CLASS_NAME,
                className
            )}
            role="menu"
            aria-label="Choose a chord"
            // A press between the chords keeps the focus on the picker, which would else close.
            tabIndex={-1}
        >
            {PITCH_CLASSES.map((root) => {
                const name = noteNames[root] ?? 'C';
                return (
                    <div key={root} className="grid grid-cols-7 gap-0.5" role="group" aria-label={name}>
                        {ADD_MENU_QUALITIES.map((quality) => (
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                key={`${String(root)}-${quality}`}
                                className="h-5 min-w-0 rounded text-[11px] text-popover-foreground/80 hover:bg-accent hover:text-accent-foreground transition-colors"
                                onClick={() => onPick(root, quality)}
                            >
                                {getChordDisplayName(name, quality)}
                            </Button>
                        ))}
                    </div>
                );
            })}
        </div>
    );
};
