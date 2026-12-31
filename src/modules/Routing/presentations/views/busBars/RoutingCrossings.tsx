import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import {
    type BuildConnectSend,
    type Crossing,
    describeBundleCrossing,
    describeBundleMasterCrossing,
    describeBusCrossing,
    describeMasterCrossing,
    describeOutput,
} from './describeCrossing';
import { outputsToFolder } from './folderRisers';
import {
    BUS_PITCH,
    FOLDER_ROW_HEIGHT,
    getFolderRowTop,
    LABEL_WIDTH,
    MASTER_HEIGHT,
    type RoutingLayout,
} from './routingLayout';
import { type RoutingLine, type RoutingModel } from './routingModel';

type Box = { x: number; y: number; width: number; height: number };

const CURSORS = {
    connect: 'cursor-pointer',
    send: 'cursor-pointer',
    output: 'disabled:cursor-default',
    loop: 'disabled:cursor-not-allowed',
    held: 'disabled:cursor-default',
} as const;

/** The place where a line `width` wide crosses the rail of a bus. */
function getRailBox({
    busId,
    x,
    width,
    layout,
    offsetY,
}: {
    busId: string;
    x: number;
    width: number;
    layout: RoutingLayout;
    offsetY: number;
}): Box {
    return { x, y: (layout.railY.get(busId) ?? 0) + 4 - layout.rail - offsetY, width, height: layout.rail };
}

type LinePlace = { x: number; width: number; layout: RoutingLayout; offsetY: number };

function getMasterBox({ x, width, layout, offsetY }: LinePlace): Box {
    return { x, y: layout.height - MASTER_HEIGHT - offsetY, width, height: MASTER_HEIGHT };
}

/** The row of the folder a line outputs to, and the line's place on it. */
function findFolderPlace(
    line: RoutingLine,
    model: RoutingModel,
    { x, width, layout, offsetY }: LinePlace
): { folder: Track; box: Box } | null {
    const row = model.folderRows.find((candidate) => outputsToFolder(line.end, candidate.track.id));
    if (!row) {
        return null;
    }
    const lineY = layout.folderY.get(row.track.id);
    if (lineY === undefined) {
        return null;
    }
    const box = { x, y: getFolderRowTop(lineY) - offsetY, width, height: FOLDER_ROW_HEIGHT };

    return { folder: row.track, box };
}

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
}): ReactElement => {
    const width = Math.min(box.width, 2 * (box.x - LABEL_WIDTH));

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-label={crossing.label}
            title={crossing.title}
            disabled={crossing.onPress === undefined}
            className={cn(
                'group absolute focus-visible:ring-inset disabled:pointer-events-auto disabled:opacity-100',
                CURSORS[crossing.state]
            )}
            style={{ left: box.x - width / 2, top: box.y, width, height: box.height }}
            onClick={crossing.onPress}
            onPointerEnter={() => onPoint(true)}
            onPointerLeave={() => onPoint(false)}
            onFocus={() => onPoint(true)}
            onBlur={() => onPoint(false)}
        >
            {crossing.state === 'connect' ? <PlusMark /> : null}
        </Button>
    );
};

type LineCrossingsProps = {
    line: RoutingLine;
    model: RoutingModel;
    layout: RoutingLayout;
    tracks: readonly Track[];
    offsetY: number;
    onPoint: (lineId: string | null) => void;
    buildConnectSend: BuildConnectSend;
};

const BundleCrossings = ({ line, model, layout, offsetY, onPoint }: LineCrossingsProps): ReactElement => {
    const x = layout.lineX.get(line.track.id) ?? 0;
    const point = (pointed: boolean): void => onPoint(pointed ? line.track.id : null);
    const place = { x, width: layout.step, layout, offsetY };
    const folderPlace = findFolderPlace(line, model, place);

    return (
        <>
            {model.buses.map((bus) => (
                <CrossingButton
                    key={bus.track.id}
                    crossing={describeBundleCrossing({ line, bus: bus.track })}
                    box={getRailBox({ busId: bus.track.id, x, width: layout.step, layout, offsetY })}
                    onPoint={point}
                />
            ))}
            {folderPlace ? (
                <CrossingButton
                    crossing={describeOutput(line.track, folderPlace.folder)}
                    box={folderPlace.box}
                    onPoint={point}
                />
            ) : null}
            {line.end.kind === 'master' ? (
                <CrossingButton
                    crossing={describeBundleMasterCrossing(line)}
                    box={getMasterBox(place)}
                    onPoint={point}
                />
            ) : null}
        </>
    );
};

const LineCrossings = (props: LineCrossingsProps): ReactElement => {
    const { line, model, layout, tracks, offsetY, onPoint, buildConnectSend } = props;
    const source = line.track;
    const x = layout.lineX.get(source.id) ?? 0;
    const width = line.kind === 'bus' ? BUS_PITCH : layout.step;
    const point = (pointed: boolean): void => onPoint(pointed ? source.id : null);
    const place = { x, width, layout, offsetY };
    const folderPlace = findFolderPlace(line, model, place);
    const otherBuses = model.buses.filter((bus) => bus.track.id !== source.id);

    return (
        <>
            {otherBuses.map((bus) => (
                <CrossingButton
                    key={bus.track.id}
                    crossing={describeBusCrossing({ source, bus: bus.track, tracks, buildConnectSend })}
                    box={getRailBox({ busId: bus.track.id, x, width, layout, offsetY })}
                    onPoint={point}
                />
            ))}
            {folderPlace ? (
                <CrossingButton
                    crossing={describeOutput(source, folderPlace.folder)}
                    box={folderPlace.box}
                    onPoint={point}
                />
            ) : null}
            <CrossingButton crossing={describeMasterCrossing(source)} box={getMasterBox(place)} onPoint={point} />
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
