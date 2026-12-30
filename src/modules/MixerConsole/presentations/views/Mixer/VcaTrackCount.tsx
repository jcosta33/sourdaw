import { type ReactElement } from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

type VcaTrackCountProps = {
    vca: Track;
    assignedTracks: readonly Track[];
};

const describeCount = (count: number): string => {
    if (count === 0) {
        return 'No tracks';
    }
    return count === 1 ? '1 track' : `${count} tracks`;
};

const LINE_CLASS_NAME = 'h-[25px] w-full shrink-0 text-center text-[11px] leading-[25px] text-text-secondary';

/** How many tracks a VCA moves, and on request which. */
export const VcaTrackCount = ({ vca, assignedTracks }: VcaTrackCountProps): ReactElement => {
    const count = describeCount(assignedTracks.length);

    if (assignedTracks.length === 0) {
        return <span className={LINE_CLASS_NAME}>{count}</span>;
    }

    return (
        <Popover>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    aria-label={`${count} moved by ${vca.name}`}
                    className={cn(
                        LINE_CLASS_NAME,
                        'cursor-pointer rounded-sm outline-none hover:text-text-primary',
                        'focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring'
                    )}
                    // Opening the list neither selects the strip nor opens its menu.
                    onClick={(event) => event.stopPropagation()}
                >
                    {count}
                </button>
            </PopoverTrigger>
            {/* The list is portalled, but its events still climb to the strip. */}
            <PopoverContent
                aria-label={`Tracks moved by ${vca.name}`}
                className="w-48"
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                onContextMenu={(event) => event.stopPropagation()}
            >
                <ul data-testid={`vca-assigned-tracks-${vca.id}`} className="flex flex-col gap-1">
                    {assignedTracks.map((member) => (
                        <li
                            key={member.id}
                            className="flex items-center gap-1.5 text-[11px] text-text-primary"
                            title={member.name}
                        >
                            <span
                                aria-hidden="true"
                                className="size-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: member.color }}
                            />
                            <span className="truncate">{member.name}</span>
                        </li>
                    ))}
                </ul>
            </PopoverContent>
        </Popover>
    );
};
