import { type RefObject } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTimelineEditingState, timelineEditingStore } from '#/modules/Arrangement/stores';
import { toggleAutomationVisibility, zoomToUsedRange } from '#/modules/Automation/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState } from '#/modules/Transport/useCases';
import { defaultWorkspaceState, workspaceStore, type WorkspaceState } from '#/modules/WorkspaceShell/stores';
import { cn } from '#/utils/Styles/cn';

import { type AutomationLane, type AutomationPoint } from '../../../../models/AutomationViewTypes';
import { useAutomationParameterUnit } from '../../../hooks/useAutomationParameterUnit';

import {
    type CurvePathSegment,
    type LaneGeometry,
    type SelectionBounds,
    type TensionHandle,
    buildLaneGeometry,
    buildRowPathSegments,
    buildTensionHandles,
    getRowSelectionBounds,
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
    isDisabled: boolean;
    snapValue: number;
    parameterUnit: string | undefined;
    containerWidth: number;
    geometry: LaneGeometry;
    visiblePoints: AutomationPoint[];
    pathSegments: CurvePathSegment[];
    tensionHandles: TensionHandle[];
    selectionBounds: SelectionBounds | null;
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
    state: AutomationLaneRowState;
};

const resolveCurveColor = (laneColor: string | undefined, trackColor: string | undefined): string =>
    laneColor ?? trackColor ?? '#a78bfa';

export const useAutomationLaneView = ({
    lane,
    trackColor,
    pixelsPerBeat,
    scrollX,
    containerWidth,
    state,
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
    const visiblePoints = visibleLanePoints(lane, geometry);
    const pathSegments = buildRowPathSegments({
        lane,
        visiblePoints,
        beatToX: geometry.beatToX,
        valueToY: geometry.valueToY,
    });
    const tensionHandles = buildTensionHandles({
        visiblePoints,
        beatToX: geometry.beatToX,
        valueToY: geometry.valueToY,
    });
    const selectionBounds = getRowSelectionBounds(lane.id, state.selectedPoints);
    const { currentValue, currentValueRef } = useLanePlayheadReadout({ lane, parameterUnit, transport });

    return {
        view: {
            isDrawMode,
            curveColor,
            isDisabled,
            snapValue,
            parameterUnit,
            containerWidth,
            geometry,
            visiblePoints,
            pathSegments,
            tensionHandles,
            selectionBounds,
            currentValue,
        },
        currentValueRef,
    };
};

export const automationLaneRowClassName = (isDisabled: boolean): string =>
    cn(
        'relative border-b border-border/20 outline-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70',
        isDisabled ? 'opacity-50' : ''
    );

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
    curveColor: view.curveColor,
    containerWidth: view.containerWidth,
    isDisabled: view.isDisabled,
    isDrawMode: view.isDrawMode,
    parameterUnit: view.parameterUnit,
    visiblePoints: view.visiblePoints,
    pathSegments: view.pathSegments,
    tensionHandles: view.tensionHandles,
    selectedPoints: state.selectedPoints,
    selectionBounds: view.selectionBounds,
    dragPointBeat: state.dragPointBeat,
    hoveredBeat: state.hoveredBeat,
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
