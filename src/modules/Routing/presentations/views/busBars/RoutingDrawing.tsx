import { type ReactElement, useId } from 'react';

import { getLineColor, getTintColor } from './getLineColor';
import { getBlockHeight, getEndY, LABEL_WIDTH, type RoutingLayout } from './routingLayout';
import { type RoutingLine, type RoutingModel } from './routingModel';
import { getBusPath, getColumnFootY, getFolderPath, type RoutingPath } from './routingPaths';

const MIN_MIXED_HEIGHT = 7;

type DrawingProps = { model: RoutingModel; layout: RoutingLayout };

const OutputPath = ({ path, color }: { path: RoutingPath; color: string }): ReactElement => (
    <>
        <path d={path.d} fill="none" style={{ stroke: color }} strokeWidth={1.6} />
        <circle cx={path.dot.x} cy={path.dot.y} r={2.6} style={{ fill: color }} />
    </>
);

const ColumnLine = ({ line, layout }: { line: RoutingLine; layout: RoutingLayout }): ReactElement => {
    const x = layout.lineX.get(line.track.id) ?? 0;
    const outputY = getEndY(line.end, layout);
    const footY = getColumnFootY(line, layout);
    const lineWidth = line.kind === 'bundle' ? 3 : 1;
    const color = getLineColor(line.track.color);

    return (
        <g opacity={line.hidden ? 0.5 : 1}>
            <rect
                data-mark="column"
                data-line={line.track.id}
                x={x - lineWidth / 2}
                y={layout.top - 2}
                width={lineWidth}
                height={footY - layout.top + 2}
                style={{ fill: color }}
            />
            <circle
                data-mark="output"
                data-line={line.track.id}
                data-row={line.end.kind === 'master' ? 'master' : line.end.id}
                cx={x}
                cy={outputY}
                r={2.6}
                style={{ fill: color }}
            />
        </g>
    );
};

const SendBlocks = ({
    line,
    model,
    layout,
    pointed,
}: DrawingProps & { line: RoutingLine; pointed: boolean }): ReactElement => {
    const x = layout.lineX.get(line.track.id) ?? 0;
    const outputBusId = line.end.kind === 'bus' ? line.end.id : null;
    // A closed folder's tracks can send to the bus the folder outputs to, so its block is drawn there too.
    const coveredBusId = line.kind === 'bundle' ? null : outputBusId;
    const sentBuses = model.buses.filter(
        (bus) => bus.track.id !== coveredBusId && bus.track.id !== line.track.id && line.sends.has(bus.track.id)
    );

    const color = getLineColor(line.track.color);
    const fill = pointed ? undefined : { fill: color };

    return (
        <g opacity={line.hidden ? 0.5 : 1}>
            {sentBuses.map((bus) => {
                const send = line.sends.get(bus.track.id);
                const base = layout.railY.get(bus.track.id) ?? 0;
                const isUneven = send !== undefined && send.agreement !== 'all';
                const shortest = isUneven ? MIN_MIXED_HEIGHT : 0;
                const height = Math.max(shortest, getBlockHeight(send?.level ?? 0, layout.rail));

                return (
                    <g key={bus.track.id}>
                        <rect
                            data-mark="send"
                            data-line={line.track.id}
                            data-row={bus.track.id}
                            x={x - 4.5}
                            y={base + 1 - height}
                            width={9}
                            height={height}
                            rx={1}
                            className={pointed ? 'fill-routing-pointed' : undefined}
                            style={fill}
                        />
                        {isUneven ? (
                            <rect
                                data-mark="several-levels"
                                data-line={line.track.id}
                                x={x - 4.5}
                                y={base + 4 - height}
                                width={9}
                                height={1.5}
                                className="fill-routing-floor"
                            />
                        ) : null}
                        {bus.track.id === outputBusId ? (
                            // The block would swallow the folder's output dot, so the dot is drawn again on it.
                            <circle
                                data-mark="output-on-send"
                                data-line={line.track.id}
                                cx={x}
                                cy={base + 0.5}
                                r={2.6}
                                className="stroke-routing-floor"
                                style={{ fill: color }}
                            />
                        ) : null}
                    </g>
                );
            })}
        </g>
    );
};

const ColumnTint = ({
    lineId,
    layout,
    className,
    color,
}: {
    lineId: string;
    layout: RoutingLayout;
    className: string;
    color?: string;
}): ReactElement | null => {
    const x = layout.lineX.get(lineId);
    if (x === undefined) {
        return null;
    }
    const width = Math.min(layout.step, 26);

    return (
        <rect
            x={x - width / 2}
            y={layout.top - 2}
            width={width}
            height={layout.height - layout.top + 2}
            className={className}
            style={color === undefined ? undefined : { color }}
        />
    );
};

const Rails = ({ model, layout }: DrawingProps): ReactElement => {
    const gradientId = useId();
    const rows = [...layout.railY.values(), ...model.folderRows.map((row) => layout.folderY.get(row.track.id) ?? 0)];

    return (
        <>
            {rows.map((y) => (
                <rect
                    key={y}
                    x={LABEL_WIDTH + 1}
                    y={y}
                    width={layout.width - LABEL_WIDTH}
                    height={1}
                    className="fill-routing-bar-line"
                />
            ))}
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" className="[stop-color:var(--color-routing-master-top)]" />
                <stop offset="0.4" className="[stop-color:var(--color-routing-master-mid)]" />
                <stop offset="1" className="[stop-color:var(--color-routing-master-bottom)]" />
            </linearGradient>
            <rect
                x={LABEL_WIDTH + 1}
                y={layout.masterY}
                width={layout.width - LABEL_WIDTH - 1}
                height={4}
                fill={`url(#${gradientId})`}
            />
        </>
    );
};

export const RoutingDrawing = ({
    model,
    layout,
    selectedLineId,
    pointedLineId,
}: DrawingProps & { selectedLineId: string | null; pointedLineId: string | null }): ReactElement => {
    const lines = [...model.columns, ...model.buses];
    const selected = lines.find((line) => line.track.id === selectedLineId);
    const bodyTop = layout.top - 2;
    const bodyHeight = layout.height - bodyTop;

    return (
        <svg
            aria-hidden="true"
            className="absolute top-0 left-0 block"
            width={layout.width}
            height={bodyHeight}
            viewBox={`0 ${bodyTop} ${layout.width} ${bodyHeight}`}
        >
            {selected ? (
                <ColumnTint
                    lineId={selected.track.id}
                    layout={layout}
                    color={getTintColor(selected.track.color)}
                    className="[fill:color-mix(in_oklab,currentColor_var(--routing-selected-weight),transparent)]"
                />
            ) : null}
            {pointedLineId === null ? null : (
                <ColumnTint lineId={pointedLineId} layout={layout} className="fill-choice-fill" />
            )}
            <Rails model={model} layout={layout} />
            {model.buses.map((bus) => (
                <g key={bus.track.id} data-mark="bus-path" data-line={bus.track.id} opacity={bus.hidden ? 0.5 : 1}>
                    <OutputPath path={getBusPath(bus, model, layout)} color={getLineColor(bus.track.color)} />
                </g>
            ))}
            {model.folderRows.map((row) => (
                <g key={row.track.id} data-mark="folder-path" data-line={row.track.id} opacity={row.hidden ? 0.5 : 1}>
                    <OutputPath path={getFolderPath(row, model, layout)} color={getLineColor(row.track.color)} />
                </g>
            ))}
            {model.columns.map((line) => (
                <ColumnLine key={line.track.id} line={line} layout={layout} />
            ))}
            {lines.map((line) => (
                <SendBlocks
                    key={line.track.id}
                    line={line}
                    model={model}
                    layout={layout}
                    pointed={line.track.id === pointedLineId}
                />
            ))}
        </svg>
    );
};
