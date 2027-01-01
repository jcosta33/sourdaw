import { type ComponentProps, type CSSProperties, type ReactElement } from 'react';

import { GripVertical, Play } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { parseCssColor } from '#/utils/UI/signalInk';

import { type SetlistItem } from '../../stores/setlistStore';
import { goToItem } from '../../useCases/setlist/goToItem';
import { updateSetlistItem } from '../../useCases/setlist/updateSetlistItem';
import { navigateSetlist } from '../helpers/navigateSetlist';
import { type useSetlistDragReorder, type SetlistDropEdge } from '../hooks/useSetlistDragReorder';
import { type useSetlistDurationEdit } from '../hooks/useSetlistDurationEdit';
import { useSetlistFieldFocus } from '../hooks/useSetlistFieldFocus';
import { useSetlistRowFocus } from '../hooks/useSetlistRowFocus';

import { SetlistSongActions } from './SetlistSongActions';
import { SetlistSongDuration } from './SetlistSongDuration';

type SongPlace = 'past' | 'current' | 'upcoming';

const ROW_CLASS_NAMES: Record<SongPlace, string> = {
    past: 'hover:bg-choice-fill-hover',
    current: 'bg-choice-fill daw-forced-on',
    upcoming: 'hover:bg-choice-fill-hover',
};

const NUMBER_CLASS_NAMES: Record<SongPlace, string> = {
    past: 'text-choice-idle',
    current: 'text-text-primary',
    upcoming: 'text-text-tertiary',
};

const NAME_CLASS_NAMES: Record<SongPlace, string> = {
    past: 'text-choice-idle group-hover:text-text-primary',
    current: 'text-text-primary',
    upcoming: 'text-text-secondary group-hover:text-text-primary',
};

const DURATION_CLASS_NAMES: Record<SongPlace, string> = {
    past: 'text-choice-idle',
    current: 'text-text-tertiary',
    upcoming: 'text-text-tertiary',
};

const DROP_EDGE_CLASS_NAMES: Record<SetlistDropEdge, string> = {
    before: 'top-0',
    after: 'bottom-0',
};

// In a list too narrow for one line, the duration and Stop after take a second, so the revealed keys never
// take the song's name.
const ROW_LINES_CLASS_NAME = cn(
    'h-[34px] items-center',
    '@max-[340px]/songs:h-auto @max-[340px]/songs:flex-wrap @max-[340px]/songs:py-1'
);

const TIMES_CLASS_NAME = cn(
    'contents',
    '@max-[340px]/songs:flex @max-[340px]/songs:basis-full @max-[340px]/songs:items-center',
    '@max-[340px]/songs:justify-end'
);

const getSongPlace = (index: number, currentIndex: number): SongPlace => {
    if (index < currentIndex) {
        return 'past';
    }
    if (index === currentIndex) {
        return 'current';
    }
    return 'upcoming';
};

// A colour that cannot be read is left out, so the strip draws its own fallback.
const stripStyle = (color: string): CSSProperties & { '--track-color'?: string } => {
    if (parseCssColor(color) === null) {
        return {};
    }
    return { '--track-color': color };
};

type SongLeadProps = { color: string; position: number; place: SongPlace };

const SongLead = ({ color, position, place }: SongLeadProps): ReactElement => (
    <>
        <span
            className="invisible flex w-2.5 shrink-0 justify-center text-choice-idle group-hover:visible group-focus-visible:visible group-has-[:focus-visible:not(input)]:visible @max-[720px]/setlist:absolute @max-[720px]/setlist:left-0 @max-[720px]/setlist:w-1.5"
            aria-hidden="true"
        >
            <GripVertical className="size-4 @max-[720px]/setlist:size-3" />
        </span>
        <span
            className="track-row-strip ml-1.5 h-5 w-[3px] shrink-0 [--track-color-shown:oklch(from_var(--track-color)_l_min(c,var(--track-color-max-chroma))_h)] forced-colors:bg-[CanvasText]"
            style={stripStyle(color)}
            data-setlist-strip
            aria-hidden="true"
        />
        <span className={cn('grid w-[34px] shrink-0 place-items-center tabular-nums', NUMBER_CLASS_NAMES[place])}>
            {place === 'current' ? <Play className="size-[11px] fill-current" aria-hidden="true" /> : position}
        </span>
    </>
);

type SongNameProps = {
    itemId: string;
    name: string;
    isEditing: boolean;
    onEdit: () => void;
    onClose: () => void;
    className: string;
};

const SongName = ({ itemId, name, isEditing, onEdit, onClose, className }: SongNameProps): ReactElement => {
    const { openerRef, noteOpening, returnFocusToOpener } = useSetlistFieldFocus();

    const commit = (next: string): void => {
        const trimmed = next.trim();
        if (trimmed.length > 0) {
            updateSetlistItem(itemId, { name: trimmed });
        }
        onClose();
    };

    if (isEditing) {
        return (
            <DawCompactInput
                size="inherit"
                className="-mx-1 h-6 w-auto min-w-0 flex-1 px-1"
                autoFocus
                defaultValue={name}
                onClick={(event) => event.stopPropagation()}
                onBlur={(event) => commit(event.target.value)}
                onKeyDown={(event) => {
                    event.stopPropagation();
                    if (event.nativeEvent.isComposing) {
                        return;
                    }
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        commit(event.currentTarget.value);
                        returnFocusToOpener();
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        onClose();
                        returnFocusToOpener();
                    }
                }}
            />
        );
    }

    return (
        <Button
            ref={openerRef}
            variant="bare"
            size="bare"
            type="button"
            className={cn('min-w-0 shrink justify-start leading-5', className)}
            title={name}
            onClick={(event) => {
                event.stopPropagation();
                noteOpening(event);
                onEdit();
            }}
        >
            <span className="truncate">{name}</span>
        </Button>
    );
};

type StopAfterKeyProps = { itemId: string; name: string; autoStop: boolean };

const StopAfterKey = ({ itemId, name, autoStop }: StopAfterKeyProps): ReactElement => (
    <Tooltip>
        <TooltipTrigger asChild>
            <Button
                size="panel-sm"
                type="button"
                className="w-[88px] shrink-0"
                aria-pressed={autoStop}
                aria-label={`Stop after ${name}`}
                onClick={(event) => {
                    event.stopPropagation();
                    updateSetlistItem(itemId, { autoStop: !autoStop });
                }}
            >
                Stop after
            </Button>
        </TooltipTrigger>
        <TooltipContent>Auto-stop after this item finishes</TooltipContent>
    </Tooltip>
);

const DropLine = ({ edge }: { edge: SetlistDropEdge | null }): ReactElement | null => {
    if (edge === null) {
        return null;
    }
    return (
        <span
            className={cn(
                'pointer-events-none absolute inset-x-0 z-10 h-px bg-border-focus forced-colors:bg-[CanvasText]',
                DROP_EDGE_CLASS_NAMES[edge]
            )}
            data-drop-edge={edge}
            aria-hidden="true"
        />
    );
};

type SongTimesProps = {
    item: SetlistItem;
    durationEdit: ReturnType<typeof useSetlistDurationEdit>;
    className: string;
};

const SongTimes = ({ item, durationEdit, className }: SongTimesProps): ReactElement => (
    <span className={TIMES_CLASS_NAME}>
        <SetlistSongDuration
            itemId={item.id}
            name={item.name}
            seconds={item.estimatedDuration}
            edit={durationEdit}
            className={className}
        />
        <StopAfterKey itemId={item.id} name={item.name} autoStop={item.autoStop} />
    </span>
);

type SetlistSongRowProps = {
    item: SetlistItem;
    index: number;
    currentIndex: number;
    isLast: boolean;
    isEditingName: boolean;
    onEditName: () => void;
    onCloseName: () => void;
    durationEdit: ReturnType<typeof useSetlistDurationEdit>;
    drag: ReturnType<typeof useSetlistDragReorder>;
    onFocus: () => void;
    onBlur: NonNullable<ComponentProps<'div'>['onBlur']>;
    onRelease: () => void;
    lastInputWasPointer: () => boolean;
};

export const SetlistSongRow = ({
    item,
    index,
    currentIndex,
    isLast,
    isEditingName,
    onEditName,
    onCloseName,
    durationEdit,
    drag,
    onFocus,
    onBlur,
    onRelease,
    lastInputWasPointer,
}: SetlistSongRowProps): ReactElement => {
    const place = getSongPlace(index, currentIndex);
    const isTabStop = index === Math.max(currentIndex, 0);
    const select = (): void => navigateSetlist(() => goToItem(index));
    const { onKeyDown, ...focusHandlers } = useSetlistRowFocus({
        lastInputWasPointer,
        onKeyboardFocus: onFocus,
        onPointerTakeover: onRelease,
        onBlur,
        onActivate: select,
    });

    return (
        <div
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-selected={place === 'current'}
            draggable
            onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', item.id);
                drag.start(index);
            }}
            onDragOver={(event) => drag.over(event, index)}
            onDrop={(event) => {
                event.preventDefault();
                drag.drop(index);
            }}
            onDragEnd={drag.end}
            onClick={select}
            onKeyDown={onKeyDown}
            {...focusHandlers}
            className={cn(
                'group relative flex shrink-0 cursor-pointer rounded-sm pr-1.5 pl-2 text-sm focus-visible:outline-solid',
                ROW_LINES_CLASS_NAME,
                // In a narrow panel the strip stands on the set name's edge, and the grip in the space before it.
                '@max-[720px]/setlist:pl-0',
                // Reaches over the gap under the row, so a song let go between two rows still lands.
                'before:absolute before:inset-x-0 before:top-full before:h-[3px]',
                FOCUS_ROW_CLASS_NAME,
                ROW_CLASS_NAMES[place]
            )}
        >
            <DropLine edge={drag.dropEdgeAt(index)} />
            <SongLead color={item.color} position={index + 1} place={place} />
            <span className="flex min-w-0 flex-1 items-center leading-5">
                <SongName
                    itemId={item.id}
                    name={item.name}
                    isEditing={isEditingName}
                    onEdit={onEditName}
                    onClose={onCloseName}
                    className={NAME_CLASS_NAMES[place]}
                />
            </span>
            <SetlistSongActions item={item} index={index} isLast={isLast} onRemoveWithoutPointer={onFocus} />
            <SongTimes item={item} durationEdit={durationEdit} className={DURATION_CLASS_NAMES[place]} />
        </div>
    );
};
