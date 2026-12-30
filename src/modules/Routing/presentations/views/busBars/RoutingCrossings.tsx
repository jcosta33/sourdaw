import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import { type Crossing, describeBusCrossing, describeMasterCrossing, describeOutput } from './describeCrossing';
import { BUS_PITCH, MASTER_HEIGHT, type RoutingLayout } from './routingLayout';
import { type RoutingLine, type RoutingModel } from './routingModel';

type Box = { x: number; y: number; width: number; height: number };

const CURSORS = {
    connect: 'cursor-pointer',
    send: 'cursor-pointer',
    output: 'disabled:cursor-default',
    loop: 'disabled:cursor-not-allowed',
} as const;

const PlusMark = (): ReactElement => (
    <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-[3px] left-1/2 size-[9px] -translate-x-1/2 border border-text-tertiary opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
    >
        <span className="absolute top-1/2 left-px h-px w-[5px] -translate-y-1/2 bg-text-primary" />
        <span className="absolute top-px left-1/2 h-[5px] w-px -translate-x-1/2 bg-text-primary" />
    </span>
);

const CrossingButton = ({
    crossing,
    box,
    onPoint,
}: {
    crossing: Crossing;
    box: Box;
    onPoint: (pointed: boolean) => void;
}): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        aria-label={crossing.label}
        title={crossing.title}
        disabled={crossing.onPress === undefined}
        className={cn('group absolute disabled:pointer-events-auto disabled:opacity-100', CURSORS[crossing.state])}
        style={{ left: box.x - box.width / 2, top: box.y, width: box.width, height: box.height }}
        onClick={crossing.onPress}
        onPointerEnter={() => onPoint(true)}
        onPointerLeave={() => onPoint(false)}
        onFocus={() => onPoint(true)}
        onBlur={() => onPoint(false)}
    >
        {crossing.state === 'connect' ? <PlusMark /> : null}
    </Button>
);

type LineCrossingsProps = {
    line: RoutingLine;
    model: RoutingModel;
    layout: RoutingLayout;
    tracks: readonly Track[];
    offsetY: number;
    onPoint: (lineId: string | null) => void;
};

/** A closed folder's sends cannot be changed here, so its column over the rails is one inert control. */
const BundleCrossings = ({ line, model, layout, offsetY, onPoint }: LineCrossingsProps): ReactElement | null => {
    if (model.buses.length === 0) {
        return null;
    }

    return (
        <CrossingButton
            crossing={{
                state: 'output',
                label: `${line.track.name}: open the folder to change its sends`,
                title: 'Open the folder to change its sends',
            }}
            box={{
                x: layout.lineX.get(line.track.id) ?? 0,
                y: layout.top - offsetY,
                width: layout.step,
                height: layout.rail * model.buses.length,
            }}
            onPoint={(pointed) => onPoint(pointed ? line.track.id : null)}
        />
    );
};

const LineCrossings = ({ line, model, layout, tracks, offsetY, onPoint }: LineCrossingsProps): ReactElement => {
    const source = line.track;
    const x = layout.lineX.get(source.id) ?? 0;
    const width = line.kind === 'bus' ? BUS_PITCH : layout.step;
    const point = (pointed: boolean): void => onPoint(pointed ? source.id : null);
    const folderRow = model.folderRows.find((row) => line.end.kind === 'folder' && row.track.id === line.end.id);
    const folderY = folderRow ? layout.folderY.get(folderRow.track.id) : undefined;
    const otherBuses = model.buses.filter((bus) => bus.track.id !== source.id);

    return (
        <>
            {otherBuses.map((bus) => (
                <CrossingButton
                    key={bus.track.id}
                    crossing={describeBusCrossing({ source, bus: bus.track, tracks })}
                    box={{
                        x,
                        y: (layout.railY.get(bus.track.id) ?? 0) + 4 - layout.rail - offsetY,
                        width,
                        height: layout.rail,
                    }}
                    onPoint={point}
                />
            ))}
            {folderRow && folderY !== undefined ? (
                <CrossingButton
                    crossing={describeOutput(source, folderRow.track)}
                    box={{ x, y: folderY - 7 - offsetY, width, height: 14 }}
                    onPoint={point}
                />
            ) : null}
            <CrossingButton
                crossing={describeMasterCrossing(source)}
                box={{ x, y: layout.height - MASTER_HEIGHT - offsetY, width, height: MASTER_HEIGHT }}
                onPoint={point}
            />
        </>
    );
};

export const RoutingCrossings = (props: Omit<LineCrossingsProps, 'line'>): ReactElement => (
    <>
        {[...props.model.columns, ...props.model.buses].map((line) =>
            line.kind === 'bundle' ? (
                <BundleCrossings key={line.track.id} line={line} {...props} />
            ) : (
                <LineCrossings key={line.track.id} line={line} {...props} />
            )
        )}
    </>
);
