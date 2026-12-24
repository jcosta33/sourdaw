import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

type KeyColumns = {
    /** The most columns, however wide the group is. */
    most: number;
    /** The narrowest a key may be, in px, before the group drops a column. */
    minWidth: number;
};

type DawKeySlotLayout =
    | {
          /** `panel` draws a line round the keys, and fills its parent so that they grow from their own widths. */
          size?: 'panel';
          /** Fill the parent and give every key the same width. */
          fullWidth?: boolean;
          columns?: never;
          keepKeyWidths?: never;
      }
    | {
          size: 'panel';
          fullWidth?: never;
          /** Fill the parent with equal columns, lined up from row to row. */
          columns: KeyColumns;
          keepKeyWidths?: never;
      }
    | {
          size: 'panel';
          fullWidth?: never;
          columns?: never;
          /**
           * Pack the keys to the left at their own widths, wrapping when narrow. Each key's text starts where a
           * list row's does, for a row of categories above a list.
           */
          keepKeyWidths: true;
      };

type DawKeySlotProps = ClosedProps<ComponentProps<'div'>> & DawKeySlotLayout;

/** The `gap-0.5` between keys, which the column width has to leave room for. */
const GAP_PX = 2;
/**
 * Held back from each column's share of the width. A browser stores the share in units of 1/64 or 1/60 px,
 * and one unit too many would push the last column to the next row. `1fr` gives the slack back.
 */
const ROUNDING_SLACK_PX = 0.02;

function columnTemplate({ most, minWidth }: KeyColumns): string {
    const share = `(100% - ${(most - 1) * GAP_PX}px) / ${most} - ${ROUNDING_SLACK_PX}px`;
    // `min(…, 100%)` keeps a lone key inside a group narrower than the key.
    return `repeat(auto-fill, minmax(max(min(${minWidth}px, 100%), ${share}), 1fr))`;
}

function layoutClassName({
    inColumns,
    fullWidth,
    keepKeyWidths,
    size,
}: {
    inColumns: boolean;
    fullWidth: boolean;
    keepKeyWidths: boolean;
    size: 'panel' | undefined;
}): string {
    if (inColumns) {
        return 'grid w-full';
    }
    if (keepKeyWidths) {
        // A list row's side padding, over the segment's wider one.
        return 'flex flex-wrap *:px-2';
    }
    if (fullWidth) {
        return 'grid w-full auto-cols-fr grid-flow-col';
    }
    return size === 'panel' ? 'flex flex-wrap *:flex-auto' : 'inline-flex w-fit max-w-full flex-wrap';
}

/** The layout that groups the `segment` buttons of one choice. It draws nothing of its own. */
export const DawKeySlot = ({
    fullWidth = false,
    keepKeyWidths = false,
    size,
    columns,
    ...props
}: DawKeySlotProps): ReactElement => {
    const template = columns ? columnTemplate(columns) : undefined;

    return (
        <div
            {...props}
            data-slot="key-slot"
            className={cn(
                'gap-0.5',
                layoutClassName({ inColumns: template !== undefined, fullWidth, keepKeyWidths, size }),
                // Keys that are one control get a line round them. A packed row of categories does not, and has no
                // side padding, so its end keys meet the slot's edges.
                size === 'panel' && (keepKeyWidths ? 'py-0.5' : KEY_GROUP_LINE_CLASS_NAME)
            )}
            style={template ? { gridTemplateColumns: template } : undefined}
        />
    );
};
