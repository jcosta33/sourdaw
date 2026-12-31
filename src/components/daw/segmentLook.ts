// How a row of parts, one of them chosen, is drawn.

import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { CHOICE_HOVER_CLASS_NAME, FOCUS_ROW_CLASS_NAME, PICK_ONE_ROW_CLASS_NAMES } from './rowState';

export type SegmentFit = 'share' | 'content';

export const SEGMENT_GROUP_CLASS_NAME = cn('h-[26px]', KEY_GROUP_LINE_CLASS_NAME);

// Equal shares come from grid columns: as flex items, a part's padding counts towards its share, so a part
// inside a bare wrapper would come out narrower than its neighbours.
export const SEGMENT_FIT_CLASS_NAMES: Record<SegmentFit, { group: string; slot: string; part: string }> = {
    share: { group: 'grid grid-flow-col auto-cols-[minmax(0,1fr)]', slot: '', part: 'px-1' },
    content: { group: 'flex w-fit max-w-full', slot: 'flex-initial', part: 'px-[10px]' },
};

export const SEGMENT_PART_CLASS_NAME = cn(
    'min-w-0 truncate text-xs outline-none select-none focus-visible:outline-solid',
    FOCUS_ROW_CLASS_NAME
);

const IDLE_CLASS_NAME = cn(PICK_ONE_ROW_CLASS_NAMES.idle, CHOICE_HOVER_CLASS_NAME, 'cursor-pointer');

/** A part that can't be used is dim, but the chosen one is a value and keeps its bright label. */
export const segmentStateClassName = ({ chosen, disabled }: { chosen: boolean; disabled: boolean }): string => {
    if (chosen) {
        return PICK_ONE_ROW_CLASS_NAMES.selected;
    }
    if (disabled) {
        return 'text-label-unavailable forced-colors:text-[GrayText]';
    }
    return IDLE_CLASS_NAME;
};
