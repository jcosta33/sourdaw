import { type RefObject } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';
import { toggleAutomationVisibility, zoomToUsedRange } from '#/modules/Automation/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { defaultWorkspaceState, workspaceStore, type WorkspaceState } from '#/modules/WorkspaceShell/stores';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { useAutomationParameterUnit } from '../../../hooks/useAutomationParameterUnit';

import { buildLineColor } from './buildLineColor';
import {
    type KeyedPoint,
    type LaneGeometry,
    type RowCurve,
    type TensionHandle,
    buildLaneGeometry,
    buildRowCurve,
    buildTensionHandles,
    keyPointsNearView,
    visibleLanePoints,
} from './rowGeometry';
import {
    type AutomationContextMenuState,
    type AutomationLaneInteractions,
    type AutomationLaneRowState,
} from './useAutomationLaneInteractions';
import { type AutomationLaneTransportState, useLanePlayheadReadout } from './useLanePlayheadReadout';

export type AutomationLaneView = {
    isDrawMode: boolean;
    curveColor: string;
    lineColor: string;
    isDisabled: boolean;
    snapValue: number;
    parameterUnit: string | undefined;
    containerWidth: number;
    geometry: LaneGeometry;
    keyedPoints: KeyedPoint[];
    visiblePoints: KeyedPoint[];
    curve: RowCurve;
    tensionHandles: TensionHandle[];
    currentValue: number | null;
};

export type AutomationLaneViewResult = {
    view: AutomationLaneView;
    currentValueRef: RefObject<HTMLSpanElement | null>;
};

type AutomationLaneViewOptions = {
    lane: AutomationLane;
    trackColor: string;
    pixelsPerBeat: number;
    scrollX: number;
    containerWidth: number;
};

const resolveCurveColor = (laneColor: string | undefined, trackColor: string | undefined): string =>
    laneColor ?? trackColor ?? 'var(--color-text-tertiary)';

export const useAutomationLaneView = ({
    lane,
    trackColor,
    pixelsPerBeat,
    scrollX,
    containerWidth,
}: AutomationLaneViewOptions): AutomationLaneViewResult => {
    const workspace = useStore<WorkspaceState>(workspaceStore, defaultWorkspaceState);
    const transport = useStore<AutomationLaneTransportState>(transportStore, defaultTransportState);
    const parameterUnit = useAutomationParameterUnit({
        trackId: lane.trackId,
        parameterTargetId: lane.parameterId,
    });
    const { snapValue } = useStore(timelineEditingStore, defaultTimelineEditingState);

    const isDrawMode = workspace.activeTool === 'draw';
    const curveColor = resolveCurveColor(lane.color, trackColor);
    const isDisabled = lane.enabled === false;
    const geometry = buildLaneGeometry({ lane, pixelsPerBeat, scrollX, containerWidth });
    const keyedPoints = keyPointsNearView(lane.points, geometry);
    const visiblePoints = visibleLanePoints(keyedPoints, geometry);
    const curve = buildRowCurve({ lane, keyedPoints, geometry });
    const tensionHandles = buildTensionHandles({ lane, keyedPoints, geometry });
    const { currentValue, currentValueRef } = useLanePlayheadReadout({ lane, parameterUnit, transport });

    return {
        view: {
            isDrawMode,
            curveColor,
            lineColor: buildLineColor(curveColor),
            isDisabled,
            snapValue,
            parameterUnit,
            containerWidth,
            geometry,
            keyedPoints,
            visiblePoints,
            curve,
            tensionHandles,
            currentValue,
        },
        currentValueRef,
    };
};

export const AUTOMATION_LANE_ROW_CLASS =
    'relative select-none border-b border-border/20 bg-[var(--color-automation-lane)] outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus';

export const buildAutomationLaneHeaderProps = (lane: AutomationLane, view: AutomationLaneView) => ({
    parameterName: lane.parameterName,
    parameterId: lane.parameterId,
    curveColor: view.curveColor,
    currentValue: view.currentValue,
    isDrawMode: view.isDrawMode,
    isYZoomed: view.geometry.isYZoomed,
    viewMin: view.geometry.vMin,
    viewMax: view.geometry.vMax,
    parameterUnit: view.parameterUnit,
    parameterRange: { minValue: lane.minValue, maxValue: lane.maxValue },
});

export const buildAutomationLaneControlsProps = (
    lane: AutomationLane,
    state: AutomationLaneRowState,
    interactions: AutomationLaneInteractions
) => ({
    isVisible: lane.visible,
    selectedCount: state.selectedPoints.length,
    onZoomToUsedRange: () => zoomToUsedRange(lane.id),
    onToggleVisibility: () => toggleAutomationVisibility(lane.id),
    onClose: interactions.handleCloseLane,
});

type AutomationLaneGraphPropsInput = {
    lane: AutomationLane;
    view: AutomationLaneView;
    state: AutomationLaneRowState;
    interactions: AutomationLaneInteractions;
};

export const buildAutomationLaneGraphProps = ({ lane, view, state, interactions }: AutomationLaneGraphPropsInput) => ({
    lane,
    geometry: view.geometry,
    lineColor: view.lineColor,
    containerWidth: view.containerWidth,
    isDisabled: view.isDisabled,
    isDrawMode: view.isDrawMode,
    parameterUnit: view.parameterUnit,
    keyedPoints: view.keyedPoints,
    visiblePoints: view.visiblePoints,
    curve: view.curve,
    tensionHandles: view.tensionHandles,
    selectedPoints: state.selectedPoints,
    currentValue: view.currentValue,
    dragPointBeat: state.dragPointBeat,
    hoveredBeat: state.hoveredBeat,
    pressedPoint: state.pressedPoint,
    pressedRingKey: state.pressedRingKey,
    enteredPoint: state.enteredPoint,
    rubberBand: state.rubberBand,
    tensionDrag: state.tensionDrag,
    handlers: interactions,
});

export const buildAutomationLaneMenuProps = (
    lane: AutomationLane,
    menu: AutomationContextMenuState,
    state: AutomationLaneRowState,
    interactions: AutomationLaneInteractions
) => ({
    x: menu.x,
    y: menu.y,
    beat: menu.beat,
    section: menu.section,
    points: lane.points,
    onCurveSelect: interactions.handleCurveSelect,
    onShapeInsert: interactions.handleShapeInsert,
    onClose: () => state.setContextMenu(null),
});
