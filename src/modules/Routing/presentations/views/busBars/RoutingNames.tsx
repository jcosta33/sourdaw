import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { selectTrackRevealingHidden } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';
import { getDrawableColor } from '#/utils/UI/trackMarkColor';

import { type Track } from '../../../models/TrackViewTypes';

import { FOLDER_ROW_HEIGHT, getFolderRowTop, LABEL_WIDTH, MASTER_HEIGHT, type RoutingLayout } from './routingLayout';
import { type RoutingLine, type RoutingModel } from './routingModel';

const NAME_BASELINE = 11;

/** The names that stand slanted over the columns. */
export const ColumnNames = ({
    columns,
    layout,
    hotLineIds,
    pinnedHeight,
    onPoint,
}: {
    columns: RoutingLine[];
    layout: RoutingLayout;
    hotLineIds: readonly (string | null)[];
    /** How much of the panel the names hold while pinned, which the scroll padding keeps clear. */
    pinnedHeight: number;
    onPoint: (lineId: string | null) => void;
}): ReactElement => (
    <>
        {columns.map((line) => {
            const { id } = line.track;
            const outputs = line.splitOutputs.length > 0 ? ', several outputs' : '';

            return (
                <Button
                    key={id}
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`${line.label} column, select track${outputs}`}
                    title={`${line.label}${outputs}`}
                    className={cn(
                        'absolute justify-start text-[11px] leading-[14px]',
                        hotLineIds.includes(id) ? 'text-text-primary' : 'text-text-secondary',
                        line.hidden ? 'opacity-50' : null
                    )}
                    style={{
                        left: (layout.lineX.get(id) ?? 0) + 3.5,
                        top: layout.top - 6 - NAME_BASELINE,
                        transformOrigin: `0 ${NAME_BASELINE}px`,
                        transform: `rotate(-${layout.turnDegrees}deg)`,
                        // A name stands inside the scroll padding, so focusing it must not scroll to move it out.
                        scrollMarginTop: -pinnedHeight,
                    }}
                    onClick={() => selectTrackRevealingHidden(id)}
                    onPointerEnter={() => onPoint(id)}
                    onPointerLeave={() => onPoint(null)}
                    onFocus={() => onPoint(id)}
                    onBlur={() => onPoint(null)}
                >
                    {layout.names.get(id)}
                </Button>
            );
        })}
    </>
);

const RowContent = ({ name, color }: { name: string; color: string | null }): ReactElement => {
    const drawable = getDrawableColor(color);
    const isNeutral = drawable === null;
    const strip = `color-mix(in oklab, ${drawable ?? ''} var(--track-strip-weight), var(--color-track-strip-mix))`;

    return (
        <>
            <span
                aria-hidden="true"
                className={cn('h-3.5 w-0.5 shrink-0', isNeutral ? 'bg-text-tertiary' : null)}
                style={isNeutral ? undefined : { backgroundColor: strip }}
            />
            <span className="truncate leading-4">{name}</span>
        </>
    );
};

// The focus ring is drawn inside the box, since a row can stand against an edge that cuts.
const ROW_CLASS_NAME =
    'absolute left-0 flex w-full items-center justify-start gap-2 pr-1.5 pl-2 text-xs focus-visible:ring-inset';

const RowName = ({
    track,
    top,
    height,
    hidden = false,
    isMaster = false,
}: {
    track: Track;
    top: number;
    height: number;
    hidden?: boolean;
    isMaster?: boolean;
}): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        aria-label={`${track.name} row, select track`}
        title={track.name}
        className={cn(
            ROW_CLASS_NAME,
            isMaster ? 'text-text-primary' : 'text-text-secondary hover:text-text-primary',
            hidden ? 'opacity-50' : null
        )}
        style={{ top, height, scrollMarginLeft: -LABEL_WIDTH }}
        onClick={() => selectTrackRevealingHidden(track.id)}
    >
        <RowContent name={track.name} color={isMaster ? null : track.color} />
    </Button>
);

/** The names down the left edge: the buses, the folders that take outputs and Master. */
export const RowNames = ({
    model,
    layout,
    offsetY,
}: {
    model: RoutingModel;
    layout: RoutingLayout;
    offsetY: number;
}): ReactElement => {
    const masterStyle = { top: layout.height - MASTER_HEIGHT - offsetY, height: MASTER_HEIGHT };

    return (
        <>
            {model.buses.map((bus) => (
                <RowName
                    key={bus.track.id}
                    track={bus.track}
                    top={(layout.railY.get(bus.track.id) ?? 0) + 4 - layout.rail - offsetY}
                    height={layout.rail}
                    hidden={bus.hidden}
                />
            ))}
            {model.folderRows.map((row) => (
                <RowName
                    key={row.track.id}
                    track={row.track}
                    top={getFolderRowTop(layout.folderY.get(row.track.id) ?? 0) - offsetY}
                    height={FOLDER_ROW_HEIGHT}
                    hidden={row.hidden}
                />
            ))}
            {model.master ? (
                <RowName track={model.master} top={masterStyle.top} height={masterStyle.height} isMaster />
            ) : (
                <span className={cn(ROW_CLASS_NAME, 'text-text-primary')} style={masterStyle}>
                    <RowContent name="Master" color={null} />
                </span>
            )}
        </>
    );
};
