import { type KeyboardEvent, type ReactElement, type RefObject } from 'react';

import { Check } from 'lucide-react';
import { createPortal } from 'react-dom';

import { menuPositionStyle } from '#/components/daw/DawContextMenuSurface';
import { DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { CHOICE_HOVER_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { getNoteNames } from '#/utils/noteNames';
import { cn } from '#/utils/Styles/cn';
import { MENU_ENTRY_CLASS_NAME, MENU_MARGIN_SLOT_CLASS_NAME, MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

import { getChordDisplayName, getChordEventName } from './chordLabel';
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
    useFlats: boolean;
    onPickRoot: (root: number) => void;
};

const ChordRootOptions = ({ event, pending, useFlats, onPickRoot }: ChordRootOptionsProps): ReactElement => {
    const noteNames = getNoteNames(useFlats);

    return (
        <Row align="stretch" wrap gap={0.5} className="pl-[26px] pr-2 pb-1" aria-label="Root" role="group">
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
        </Row>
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

const TRACK_ACTION_CLASS = `${MENU_ENTRY_CLASS_NAME} flex w-full items-center text-popover-foreground hover:bg-accent hover:text-accent-foreground`;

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
    const noteNames = getNoteNames(useFlats);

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
                className={cn(TRACK_ACTION_CLASS, enabled ? 'daw-key-quiet daw-quiet-chosen' : '')}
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
                MENU_PANEL_CLASS_NAME
            )}
            style={menuPositionStyle({
                x: contextMenu.x,
                y: contextMenu.y,
                xClampOffset: 200,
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
    const noteNames = getNoteNames(useFlats);

    return (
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
            {PITCH_CLASSES.map((root) => {
                const name = noteNames[root] ?? 'C';
                return (
                    <div key={root}>
                        <div className="px-1.5 pt-1 pb-0.5 text-[11px] font-bold text-text-tertiary uppercase tracking-wider">
                            {name}
                        </div>
                        <Row align="stretch" wrap gap={0.5} className="px-1 pb-1">
                            {ADD_MENU_QUALITIES.map((quality) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    key={`${String(root)}-${quality}`}
                                    className="rounded px-1.5 py-0.5 text-[11px] text-popover-foreground/80 hover:bg-accent hover:text-accent-foreground transition-colors"
                                    onClick={() => onPick(root, quality)}
                                >
                                    {getChordDisplayName(name, quality)}
                                </Button>
                            ))}
                        </Row>
                    </div>
                );
            })}
        </div>
    );
};
