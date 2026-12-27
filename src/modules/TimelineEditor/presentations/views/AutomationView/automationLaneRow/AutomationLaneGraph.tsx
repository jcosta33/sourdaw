import { type MouseEvent, type ReactElement, type RefObject } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { curveLabel, formatParameterValue, type ParameterDisplayRange } from '../../../helpers/automationLaneConstants';
import { LANE_HEIGHT } from '../../../helpers/automationViewHelpers';
import { AutomationObjectRegion } from '../AutomationObjectRegion';

import {
    type CurvePathSegment,
    type LaneGeometry,
    type RubberBand,
    type SelectionBounds,
    type SelectionOverlay,
    type TensionDrag,
    type TensionHandle,
    buildRubberBandRect,
    buildSelectionOverlay,
} from './rowGeometry';
import { type AutomationLanePointHandlers } from './useAutomationLaneInteractions';

export type AutomationLaneGraphProps = {
    lane: AutomationLane;
    svgRef: RefObject<SVGSVGElement | null>;
    geometry: LaneGeometry;
    curveColor: string;
    containerWidth: number;
    isDisabled: boolean;
    isDrawMode: boolean;
    parameterUnit: string | undefined;
    visiblePoints: AutomationPoint[];
    pathSegments: CurvePathSegment[];
    tensionHandles: TensionHandle[];
    selectedPoints: number[];
    selectionBounds: SelectionBounds | null;
    dragPointBeat: number | null;
    hoveredBeat: number | null;
    rubberBand: RubberBand | null;
    tensionDrag: TensionDrag | null;
    handlers: AutomationLanePointHandlers;
};

type GridLinesProps = {
    containerWidth: number;
    geometry: LaneGeometry;
};

const GridLines = ({ containerWidth, geometry }: GridLinesProps): ReactElement => (
    <>
        {/* Grid lines */}
        {Array.from({ length: 5 }).map((_, index) => {
            const y = (LANE_HEIGHT / 4) * index;
            return (
                <line
                    key={y}
                    x1={0}
                    y1={y}
                    x2={containerWidth}
                    y2={y}
                    stroke="rgba(255,255,255,0.04)"
                    strokeWidth={1}
                />
            );
        })}

        {/* Beat grid */}
        {Array.from({ length: Math.ceil(containerWidth / geometry.pixelsPerBeat) + 1 }).map((_, index) => {
            const beat = Math.floor(geometry.viewportStartBeat) + index;
            const x = geometry.beatToX(beat);
            return (
                <line
                    key={`beat-${beat}`}
                    x1={x}
                    y1={0}
                    x2={x}
                    y2={LANE_HEIGHT}
                    stroke={beat % 4 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.03)'}
                    strokeWidth={1}
                />
            );
        })}

        {geometry.showZeroLine ? (
            <line
                x1={0}
                y1={geometry.valueToY(0)}
                x2={containerWidth}
                y2={geometry.valueToY(0)}
                stroke="rgba(255,255,255,0.15)"
                strokeWidth={1}
                strokeDasharray="4 3"
            />
        ) : null}
    </>
);

type CurvePathsProps = {
    pathSegments: CurvePathSegment[];
    curveColor: string;
    isDisabled: boolean;
};

const CurvePaths = ({ pathSegments, curveColor, isDisabled }: CurvePathsProps): ReactElement => (
    <>
        {/* Fill under curve segments */}
        {pathSegments.map((seg) =>
            seg.fillD ? (
                <path key={seg.fillD} d={seg.fillD} fill={curveColor} fillOpacity={isDisabled ? 0.04 : 0.1} />
            ) : null
        )}

        {/* Curve line segments */}
        {pathSegments.map((seg) => (
            <path
                key={seg.pathD}
                d={seg.pathD}
                fill="none"
                stroke={curveColor}
                strokeOpacity={isDisabled ? 0.3 : 0.8}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={isDisabled ? '4 4' : undefined}
            />
        ))}
    </>
);

type AutomationObjectsProps = {
    objects: AutomationLane['objects'] | undefined;
    geometry: LaneGeometry;
    containerWidth: number;
    curveColor: string;
};

const AutomationObjects = ({ objects, geometry, containerWidth, curveColor }: AutomationObjectsProps): ReactElement => (
    <>
        {(objects ?? []).map((obj) => {
            const objX = geometry.beatToX(obj.startBeat);
            const objW = geometry.beatToX(obj.endBeat) - objX;
            if (objX + objW < 0 || objX > containerWidth) {
                return null;
            }
            return <AutomationObjectRegion key={obj.id} object={obj} x={objX} width={objW} curveColor={curveColor} />;
        })}
    </>
);

type TensionHandlesProps = {
    tensionHandles: TensionHandle[];
    curveColor: string;
    activeBeat: number | null;
    onTensionMouseDown: (pointBeat: number, event: MouseEvent<SVGCircleElement>) => void;
};

const TensionHandles = ({
    tensionHandles,
    curveColor,
    activeBeat,
    onTensionMouseDown,
}: TensionHandlesProps): ReactElement => (
    <>
        {tensionHandles.map((th) => {
            const isActive = activeBeat === th.beat;
            return (
                <g key={`tension-${th.beat}`} data-tension-handle="true">
                    <circle
                        cx={th.cx}
                        cy={th.cy}
                        r={12}
                        fill="transparent"
                        className="cursor-ns-resize"
                        onMouseDown={(event) => onTensionMouseDown(th.beat, event)}
                    />
                    <circle
                        cx={th.cx}
                        cy={th.cy}
                        r={isActive ? 5 : 3.5}
                        fill={isActive ? 'white' : 'rgba(255,255,255,0.3)'}
                        stroke={curveColor}
                        strokeWidth={1.5}
                        pointerEvents="none"
                        style={{ filter: isActive ? `drop-shadow(0 0 6px ${curveColor})` : undefined }}
                    />
                    {isActive ? (
                        <text
                            x={th.cx + 10}
                            y={th.cy + 4}
                            className="text-[8px] fill-white font-mono"
                            pointerEvents="none"
                        >
                            {(th.tension >= 0 ? '+' : '') + th.tension.toFixed(2)}
                        </text>
                    ) : null}
                </g>
            );
        })}
    </>
);

type BreakpointNodeProps = {
    point: AutomationPoint;
    cx: number;
    cy: number;
    isDragging: boolean;
    isHovered: boolean;
    isSelected: boolean;
    curveColor: string;
    parameterId: string;
    parameterUnit: string | undefined;
    parameterRange: ParameterDisplayRange;
    handlers: AutomationLanePointHandlers;
};

type BreakpointFlags = { isDragging: boolean; isHovered: boolean; isSelected: boolean };

const breakpointNodeSize = ({ isDragging, isHovered, isSelected }: BreakpointFlags): number => {
    if (isDragging) {
        return 6;
    }
    if (isHovered || isSelected) {
        return 5;
    }
    return 4;
};

const breakpointNodeGlow = (options: BreakpointFlags & { curveColor: string }): string => {
    const { isDragging, isHovered, isSelected, curveColor } = options;
    if (isDragging) {
        return `drop-shadow(0 0 8px ${curveColor})`;
    }
    if (isHovered || isSelected) {
        return `drop-shadow(0 0 4px ${curveColor})`;
    }
    return `drop-shadow(0 0 2px ${curveColor})`;
};

const breakpointFill = (options: { isDragging: boolean; isSelected: boolean; curveColor: string }): string => {
    const { isDragging, isSelected, curveColor } = options;
    if (isDragging || isSelected) {
        return 'white';
    }
    return curveColor;
};

const breakpointStrokeWidth = (options: { isDragging: boolean; isSelected: boolean }): number => {
    const { isDragging, isSelected } = options;
    if (isDragging || isSelected) {
        return 2;
    }
    return 1.5;
};

const breakpointShowsCurveLabel = (curve: AutomationPoint['curve'], isDragging: boolean): boolean =>
    curve !== 'linear' && !isDragging;

const breakpointShowsTooltip = (options: { isHovered: boolean; isDragging: boolean }): boolean =>
    options.isHovered && !options.isDragging;

const BreakpointNode = ({
    point,
    cx,
    cy,
    isDragging,
    isHovered,
    isSelected,
    curveColor,
    parameterId,
    parameterUnit,
    parameterRange,
    handlers,
}: BreakpointNodeProps): ReactElement => {
    const nodeSize = breakpointNodeSize({ isDragging, isHovered, isSelected });
    const nodeGlow = breakpointNodeGlow({ isDragging, isHovered, isSelected, curveColor });
    const isHighlighted = isDragging || isHovered || isSelected;
    const showCurveLabel = breakpointShowsCurveLabel(point.curve, isDragging);
    const showTooltip = breakpointShowsTooltip({ isHovered, isDragging });

    return (
        <g data-auto-point="true">
            <circle
                cx={cx}
                cy={cy}
                r={10}
                fill="transparent"
                className="cursor-grab"
                onMouseDown={(event) => handlers.onPointMouseDown(point, event)}
                onDoubleClick={(event) => handlers.onPointDoubleClick(point.beat, event)}
                onContextMenu={(event) => handlers.onPointContextMenu(point.beat, event)}
                onMouseEnter={() => handlers.onPointMouseEnter(point.beat)}
                onMouseLeave={handlers.onPointMouseLeave}
            />
            {isHighlighted ? (
                <circle cx={cx} cy={cy} r={nodeSize + 3} fill={curveColor} fillOpacity={0.15} pointerEvents="none" />
            ) : null}
            <circle
                cx={cx}
                cy={cy}
                r={nodeSize}
                fill={breakpointFill({ isDragging, isSelected, curveColor })}
                stroke={isSelected ? curveColor : 'white'}
                strokeWidth={breakpointStrokeWidth({ isDragging, isSelected })}
                pointerEvents="none"
                style={{ filter: nodeGlow }}
            />
            {showCurveLabel ? (
                <text
                    x={cx + 8}
                    y={cy - 8}
                    className="text-[8px] fill-muted-foreground/60 pointer-events-none font-mono"
                >
                    {curveLabel(point.curve)}
                </text>
            ) : null}
            {showTooltip ? (
                <BreakpointValueTooltip
                    cx={cx}
                    cy={cy}
                    value={formatParameterValue(point.value, parameterId, parameterUnit, parameterRange)}
                />
            ) : null}
        </g>
    );
};

type BreakpointValueTooltipProps = { cx: number; cy: number; value: string };

const BreakpointValueTooltip = ({ cx, cy, value }: BreakpointValueTooltipProps): ReactElement => (
    <g pointerEvents="none">
        <rect
            x={cx - 24}
            y={cy - 22}
            width={48}
            height={14}
            rx={3}
            fill="rgba(0,0,0,0.8)"
            stroke="rgba(255,255,255,0.2)"
            strokeWidth={0.5}
        />
        <text x={cx} y={cy - 12} textAnchor="middle" className="text-[8px] fill-white font-mono">
            {value}
        </text>
    </g>
);

type BreakpointNodesProps = {
    lane: Pick<AutomationLane, 'parameterId' | 'minValue' | 'maxValue'>;
    visiblePoints: AutomationPoint[];
    geometry: LaneGeometry;
    curveColor: string;
    parameterUnit: string | undefined;
    dragPointBeat: number | null;
    hoveredBeat: number | null;
    selectedSet: Set<number>;
    handlers: AutomationLanePointHandlers;
};

const BreakpointNodes = ({
    lane,
    visiblePoints,
    geometry,
    curveColor,
    parameterUnit,
    dragPointBeat,
    hoveredBeat,
    selectedSet,
    handlers,
}: BreakpointNodesProps): ReactElement => {
    const parameterRange: ParameterDisplayRange = { minValue: lane.minValue, maxValue: lane.maxValue };
    return (
        <>
            {visiblePoints.map((point, ptIdx) => (
                <BreakpointNode
                    key={`pt-${String(ptIdx)}-${point.beat}`}
                    point={point}
                    cx={geometry.beatToX(point.beat)}
                    cy={geometry.valueToY(point.value)}
                    isDragging={dragPointBeat === point.beat}
                    isHovered={hoveredBeat === point.beat}
                    isSelected={selectedSet.has(point.beat)}
                    curveColor={curveColor}
                    parameterId={lane.parameterId}
                    parameterUnit={parameterUnit}
                    parameterRange={parameterRange}
                    handlers={handlers}
                />
            ))}
        </>
    );
};

type SelectionHandlesProps = { overlay: SelectionOverlay; curveColor: string };

const SelectionHandles = ({ overlay, curveColor }: SelectionHandlesProps): ReactElement => (
    <g pointerEvents="none">
        <rect
            x={overlay.box.x}
            y={overlay.box.y}
            width={overlay.box.width}
            height={overlay.box.height}
            fill="none"
            stroke={curveColor}
            strokeWidth={1}
            strokeDasharray="4 2"
            strokeOpacity={0.5}
        />
        {overlay.handles.map((handle) => (
            <rect
                key={`handle-${overlay.handles.indexOf(handle)}`}
                x={handle.x - 3}
                y={handle.y - 3}
                width={6}
                height={6}
                fill="white"
                stroke={curveColor}
                strokeWidth={1}
            />
        ))}
    </g>
);

export const AutomationLaneGraph = (props: AutomationLaneGraphProps): ReactElement => {
    const {
        lane,
        svgRef,
        geometry,
        curveColor,
        containerWidth,
        isDisabled,
        isDrawMode,
        parameterUnit,
        visiblePoints,
        pathSegments,
        tensionHandles,
        selectedPoints,
        selectionBounds,
        dragPointBeat,
        hoveredBeat,
        rubberBand,
        tensionDrag,
        handlers,
    } = props;

    const selectedSet = new Set(selectedPoints);
    const selectionOverlay = buildSelectionOverlay(selectionBounds, geometry.beatToX, geometry.valueToY);
    const rubberBandRect = buildRubberBandRect(rubberBand);
    const activeTensionBeat = tensionDrag?.beat ?? null;

    return (
        <svg
            ref={svgRef}
            className={cn('w-full h-full', isDrawMode ? 'cursor-cell' : 'cursor-crosshair')}
            style={{ width: containerWidth }}
        >
            {/* Transparent rect for event capture on empty SVG space */}
            <rect x={0} y={0} width={containerWidth} height={LANE_HEIGHT} fill="transparent" />

            <GridLines containerWidth={containerWidth} geometry={geometry} />
            <CurvePaths pathSegments={pathSegments} curveColor={curveColor} isDisabled={isDisabled} />
            <AutomationObjects
                objects={lane.objects}
                geometry={geometry}
                containerWidth={containerWidth}
                curveColor={curveColor}
            />
            <TensionHandles
                tensionHandles={tensionHandles}
                curveColor={curveColor}
                activeBeat={activeTensionBeat}
                onTensionMouseDown={handlers.onTensionMouseDown}
            />
            <BreakpointNodes
                lane={lane}
                visiblePoints={visiblePoints}
                geometry={geometry}
                curveColor={curveColor}
                parameterUnit={parameterUnit}
                dragPointBeat={dragPointBeat}
                hoveredBeat={hoveredBeat}
                selectedSet={selectedSet}
                handlers={handlers}
            />

            {/* Rubber-band selection rectangle */}
            {rubberBandRect !== null ? (
                <rect
                    x={rubberBandRect.x}
                    y={rubberBandRect.y}
                    width={rubberBandRect.width}
                    height={rubberBandRect.height}
                    fill={curveColor}
                    fillOpacity={0.1}
                    stroke={curveColor}
                    strokeWidth={1}
                    strokeDasharray="3 2"
                    pointerEvents="none"
                />
            ) : null}

            {/* Selection stretch handles */}
            {selectionOverlay !== null && selectedPoints.length > 1 && rubberBand === null ? (
                <SelectionHandles overlay={selectionOverlay} curveColor={curveColor} />
            ) : null}
        </svg>
    );
};
