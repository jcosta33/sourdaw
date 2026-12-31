import { type ReactElement, type RefObject } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { formatParameterValue } from '../../../helpers/automationLaneConstants';
import { LANE_HEIGHT } from '../../../helpers/automationViewHelpers';
import { AutomationObjectRegion } from '../AutomationObjectRegion';

import { buildLaneOverlayAreas } from './buildLaneOverlayAreas';
import { LaneBackdrop } from './LaneBackdrop';
import { LaneCurve } from './LaneCurve';
import { LaneLiftedLabel } from './LaneLiftedLabel';
import { LanePointLabels } from './LanePointLabels';
import { LanePoints } from './LanePoints';
import { LaneTensionRings } from './LaneTensionRings';
import { resolveLiftedLabel } from './resolveLiftedLabel';
import {
    type KeyedPoint,
    type LaneGeometry,
    type RowCurve,
    type RubberBand,
    type TensionDrag,
    type TensionHandle,
    buildRubberBandRect,
} from './rowGeometry';
import { type AutomationLanePointHandlers } from './useAutomationLaneInteractions';

export type AutomationLaneGraphProps = {
    lane: AutomationLane;
    svgRef: RefObject<SVGSVGElement | null>;
    geometry: LaneGeometry;
    lineColor: string;
    containerWidth: number;
    isDisabled: boolean;
    isDrawMode: boolean;
    parameterUnit: string | undefined;
    keyedPoints: KeyedPoint[];
    visiblePoints: KeyedPoint[];
    curve: RowCurve;
    tensionHandles: TensionHandle[];
    selectedPoints: number[];
    dragPointBeat: number | null;
    hoveredBeat: number | null;
    pressedPoint: AutomationPoint | null;
    pressedRingKey: string | null;
    enteredPoint: AutomationPoint | null;
    rubberBand: RubberBand | null;
    tensionDrag: TensionDrag | null;
    handlers: AutomationLanePointHandlers;
    currentValue: number | null;
    isCollapsible: boolean;
};

type AutomationObjectsProps = {
    objects: AutomationLane['objects'] | undefined;
    geometry: LaneGeometry;
    containerWidth: number;
    lineColor: string;
};

const AutomationObjects = ({ objects, geometry, containerWidth, lineColor }: AutomationObjectsProps): ReactElement => (
    <>
        {(objects ?? []).map((obj) => {
            const objX = geometry.beatToX(obj.startBeat);
            const objW = geometry.beatToX(obj.endBeat) - objX;
            if (objX + objW < 0 || objX > containerWidth) {
                return null;
            }
            return <AutomationObjectRegion key={obj.id} object={obj} x={objX} width={objW} lineColor={lineColor} />;
        })}
    </>
);

type RubberBandOutlineProps = { rubberBand: RubberBand | null; lineColor: string };

const RubberBandOutline = ({ rubberBand, lineColor }: RubberBandOutlineProps): ReactElement | null => {
    const rect = buildRubberBandRect(rubberBand);
    if (rect === null) {
        return null;
    }
    return (
        <rect
            data-rubber-band="true"
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
            fill={lineColor}
            fillOpacity={0.1}
            stroke={lineColor}
            strokeWidth={1}
            pointerEvents="none"
        />
    );
};

export const AutomationLaneGraph = (props: AutomationLaneGraphProps): ReactElement => {
    const { lane, svgRef, geometry, lineColor, containerWidth, parameterUnit, tensionHandles, handlers } = props;

    const formatValue = (value: number): string =>
        formatParameterValue(value, lane.parameterId, parameterUnit, {
            minValue: lane.minValue,
            maxValue: lane.maxValue,
        });
    const tensionBeat = props.tensionDrag?.beat ?? null;
    const lifted = resolveLiftedLabel({
        points: lane.points,
        geometry,
        tensionHandles,
        tensionBeat,
        pressedRingKey: props.pressedRingKey,
        dragPointBeat: props.dragPointBeat,
        hoveredBeat: props.hoveredBeat,
        pressedPoint: props.pressedPoint,
        enteredPoint: props.enteredPoint,
        formatValue,
    });

    return (
        <>
            <svg
                ref={svgRef}
                className={cn('w-full h-full', props.isDrawMode ? 'cursor-cell' : 'cursor-crosshair')}
                style={{ width: containerWidth }}
            >
                {/* Transparent rect for event capture on empty SVG space */}
                <rect x={0} y={0} width={containerWidth} height={LANE_HEIGHT} fill="transparent" />

                <LaneBackdrop containerWidth={containerWidth} geometry={geometry} />
                <LaneCurve curve={props.curve} lineColor={lineColor} isDisabled={props.isDisabled} />
                <AutomationObjects
                    objects={lane.objects}
                    geometry={geometry}
                    containerWidth={containerWidth}
                    lineColor={lineColor}
                />
                <LaneTensionRings
                    tensionHandles={tensionHandles}
                    lineColor={lineColor}
                    activeBeat={tensionBeat}
                    onTensionMouseDown={handlers.onTensionMouseDown}
                />
                <LanePoints
                    visiblePoints={props.visiblePoints}
                    geometry={geometry}
                    lineColor={lineColor}
                    dragPointBeat={props.dragPointBeat}
                    hoveredBeat={props.hoveredBeat}
                    selectedPoints={props.selectedPoints}
                    handlers={handlers}
                />
                <LanePointLabels
                    points={lane.points}
                    keyedPoints={props.keyedPoints}
                    geometry={geometry}
                    containerWidth={containerWidth}
                    formatValue={formatValue}
                    omittedKey={lifted.pointKey}
                    keepClear={buildLaneOverlayAreas({
                        width: containerWidth,
                        lane,
                        geometry,
                        parameterUnit,
                        currentValue: props.currentValue,
                        isDrawMode: props.isDrawMode,
                        isCollapsible: props.isCollapsible,
                        selectedCount: props.selectedPoints.length,
                    })}
                />
                <RubberBandOutline rubberBand={props.rubberBand} lineColor={lineColor} />
            </svg>
            {lifted.label !== null ? <LaneLiftedLabel {...lifted.label} laneWidth={containerWidth} /> : null}
        </>
    );
};
