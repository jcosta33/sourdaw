import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { selectTrackRevealingHidden } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import { FOLDER_ROW_HEIGHT, MASTER_HEIGHT, type RoutingLayout } from './routingLayout';
import { type RoutingLine, type RoutingModel } from './routingModel';

const NAME_BASELINE = 11;

/** The names that stand slanted over the columns. */
export const ColumnNames = ({
    columns,
    layout,
    hotLineIds,
    onPoint,
}: {
    columns: RoutingLine[];
    layout: RoutingLayout;
    hotLineIds: readonly (string | null)[];
    onPoint: (lineId: string | null) => void;
}): ReactElement => (
    <>
        {columns.map((line) => {
            const { id } = line.track;
            const outputs = line.severalOutputs ? ', several outputs' : '';

            return (
                <Button
                    key={id}
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`${line.label} column, select track`}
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
    const strip = `color-mix(in oklab, ${color ?? ''} var(--track-strip-weight), var(--color-track-strip-mix))`;

    return (
        <>
            <span
                aria-hidden="true"
                className={cn('h-3.5 w-0.5 shrink-0', color === null ? 'bg-text-tertiary' : null)}
                style={color === null ? undefined : { backgroundColor: strip }}
            />
            <span className="truncate leading-4">{name}</span>
        </>
    );
};

const ROW_CLASS_NAME = 'absolute left-0 flex w-full items-center justify-start gap-2 pr-1.5 pl-2 text-xs';

const RowName = ({ track, top, height }: { track: Track; top: number; height: number }): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        aria-label={`${track.name} row, select track`}
        title={track.name}
        className={cn(ROW_CLASS_NAME, 'text-text-secondary hover:text-text-primary')}
        style={{ top, height }}
        onClick={() => selectTrackRevealingHidden(track.id)}
    >
        <RowContent name={track.name} color={track.color} />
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
                />
            ))}
            {model.folderRows.map((row) => (
                <RowName
                    key={row.track.id}
                    track={row.track}
                    top={(layout.folderY.get(row.track.id) ?? 0) - FOLDER_ROW_HEIGHT / 2 - offsetY}
                    height={FOLDER_ROW_HEIGHT}
                />
            ))}
            {model.master ? (
                <RowName track={model.master} top={masterStyle.top} height={masterStyle.height} />
            ) : (
                <span className={cn(ROW_CLASS_NAME, 'text-text-primary')} style={masterStyle}>
                    <RowContent name="Master" color={null} />
                </span>
            )}
        </>
    );
};
