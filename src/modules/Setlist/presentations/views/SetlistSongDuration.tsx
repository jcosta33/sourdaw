import { type ReactElement } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

import { formatSetlistDuration } from '../../useCases/setlist/formatSetlistDuration';
import { type useSetlistDurationEdit } from '../hooks/useSetlistDurationEdit';
import { useSetlistFieldFocus } from '../hooks/useSetlistFieldFocus';

type SetlistSongDurationProps = {
    itemId: string;
    name: string;
    seconds: number;
    edit: ReturnType<typeof useSetlistDurationEdit>;
    /** The colour the row's place in the set gives the value. */
    className: string;
};

export const SetlistSongDuration = ({
    itemId,
    name,
    seconds,
    edit,
    className,
}: SetlistSongDurationProps): ReactElement => {
    const label = formatSetlistDuration(seconds);
    const session = edit.session;
    const { openerRef, noteOpening, returnFocusToOpener } = useSetlistFieldFocus();

    if (session !== null && session.itemId === itemId) {
        return (
            <DawCompactInput
                size="micro"
                align="right"
                className="mr-3.5 w-14 shrink-0 tabular-nums"
                autoFocus
                aria-label={`Duration for ${name}`}
                aria-invalid={session.invalid || undefined}
                placeholder="m:ss"
                value={session.draft}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onFocus={(event) => event.currentTarget.select()}
                onChange={(event) => edit.change(session.sessionId, event.target.value)}
                onBlur={(event) => edit.blur(session, event.target.value)}
                onKeyDown={(event) => {
                    if (edit.keyDown(event, session)) {
                        returnFocusToOpener();
                    }
                }}
            />
        );
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    ref={openerRef}
                    variant="bare"
                    size="bare"
                    type="button"
                    className={cn('mr-3.5 w-11 shrink-0 justify-end tabular-nums hover:text-text-primary', className)}
                    aria-label={`Duration for ${name}: ${label}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        noteOpening(event);
                        edit.start(itemId, seconds);
                    }}
                    onDoubleClick={(event) => event.stopPropagation()}
                >
                    {label}
                </Button>
            </TooltipTrigger>
            <TooltipContent>Edit song duration (m:ss or seconds; 0:00 disables auto-end)</TooltipContent>
        </Tooltip>
    );
};
