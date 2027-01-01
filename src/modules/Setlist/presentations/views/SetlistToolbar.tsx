import { type ComponentProps, type ReactElement, useState } from 'react';

import { Plus } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type SetlistState } from '../../stores/setlistStore';
import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { renameSetlist } from '../../useCases/setlist/renameSetlist';
import { toggleAutoAdvance } from '../../useCases/setlist/toggleAutoAdvance';
import { SetlistCountInControl } from '../components/SetlistCountInControl';
import { useSetlistFieldFocus } from '../hooks/useSetlistFieldFocus';

type SetlistProgressDisplay = {
    currentLabel: string;
    remainingLabel: string;
};

// Derives from the subscribed `state` rather than re-reading the store, a non-reactive path that would
// silently desync if that subscription were ever narrowed.
const buildProgressDisplay = (state: SetlistState): SetlistProgressDisplay => {
    if (state.items.length === 0) {
        return { currentLabel: '0 of 0', remainingLabel: '0:00 remaining' };
    }
    const current = state.currentIndex + 1;
    const total = state.items.length;
    const remaining = state.items
        .slice(state.currentIndex)
        .reduce((sum, item) => sum + item.estimatedDuration + item.gapSeconds, 0);
    return {
        currentLabel: `${current} of ${total}`,
        remainingLabel: `${formatSetlistDuration(remaining)} remaining`,
    };
};

const SetlistName = ({ name }: { name: string }): ReactElement => {
    const [isEditing, setIsEditing] = useState(false);
    const { openerRef, noteOpening, returnFocusToOpener } = useSetlistFieldFocus();

    const commit = (next: string): void => {
        const trimmed = next.trim();
        if (trimmed.length > 0) {
            renameSetlist(trimmed);
        }
        setIsEditing(false);
    };

    return (
        <span className="flex min-w-0 shrink items-center text-[15px] leading-5 [font-weight:var(--weight-medium)]">
            {isEditing ? (
                <DawCompactInput
                    size="inherit"
                    className="h-[26px] w-48 max-w-full px-1.5"
                    autoFocus
                    defaultValue={name}
                    onBlur={(event) => commit(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            event.stopPropagation();
                            return;
                        }
                        if (event.key === 'Enter') {
                            event.preventDefault();
                            commit(event.currentTarget.value);
                            returnFocusToOpener();
                        } else if (event.key === 'Escape') {
                            event.preventDefault();
                            setIsEditing(false);
                            returnFocusToOpener();
                        }
                    }}
                />
            ) : (
                <Button
                    ref={openerRef}
                    variant="bare"
                    size="bare"
                    type="button"
                    className="h-[26px] min-w-0 shrink px-1.5 text-text-primary"
                    title={name}
                    onClick={(event) => {
                        noteOpening(event);
                        setIsEditing(true);
                    }}
                >
                    <span className="truncate">{name}</span>
                </Button>
            )}
        </span>
    );
};

type SetlistToolbarProps = {
    state: SetlistState;
    onAdd: () => void;
    addFocusHandlers: Pick<ComponentProps<'button'>, 'onFocus' | 'onBlur' | 'onPointerDown'>;
};

export const SetlistToolbar = ({ state, onAdd, addFocusHandlers }: SetlistToolbarProps): ReactElement => {
    const progress = buildProgressDisplay(state);
    const autoAdvanceLabel = `Auto-advance: ${state.autoAdvance ? 'on' : 'off'}`;

    return (
        // Where the panel is too narrow for one line, the controls move to a second rather than be cut.
        <div
            role="toolbar"
            aria-label="Setlist"
            className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-x-3.5 gap-y-1 px-1.5 py-1.5"
        >
            <div className="mr-auto flex min-w-0 items-center">
                <SetlistName name={state.name} />
                <span className="ml-2.5 shrink-0 text-xs leading-4 whitespace-nowrap text-text-secondary">
                    {progress.currentLabel}
                </span>
                <span className="ml-3.5 shrink-0 text-xs leading-4 whitespace-nowrap text-text-tertiary">
                    {progress.remainingLabel}
                </span>
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-x-3.5 gap-y-1 @max-[560px]/setlist:w-full @max-[560px]/setlist:gap-x-2">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            size="bar"
                            aria-label={autoAdvanceLabel}
                            aria-pressed={state.autoAdvance}
                            onClick={toggleAutoAdvance}
                        >
                            Auto-advance
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>Auto-advance to next item</TooltipContent>
                </Tooltip>

                <SetlistCountInControl countInBars={state.countInBars} />

                {state.items.length > 0 ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                size="bar"
                                className="w-[84px]"
                                aria-label="Add setlist item"
                                data-testid="setlist-add-item"
                                data-setlist-control="header-add"
                                onClick={onAdd}
                                {...addFocusHandlers}
                            >
                                <Plus className="size-3" aria-hidden="true" />
                                Add
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>Add item to setlist</TooltipContent>
                    </Tooltip>
                ) : null}
            </div>
        </div>
    );
};
