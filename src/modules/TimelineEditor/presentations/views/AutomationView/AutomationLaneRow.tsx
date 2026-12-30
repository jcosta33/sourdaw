import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type AutomationLane } from '../../../models/AutomationViewTypes';
import { LANE_HEIGHT } from '../../helpers/automationViewHelpers';

import { AutomationContextMenu } from './AutomationContextMenu';
import { AutomationLaneControls } from './AutomationLaneControls';
import { AutomationLaneHeader } from './AutomationLaneHeader';
import { AutomationLaneGraph } from './automationLaneRow/AutomationLaneGraph';
import {
    buildAutomationLaneInteractions,
    useAutomationLaneRefs,
    useAutomationLaneState,
} from './automationLaneRow/useAutomationLaneInteractions';
import {
    AUTOMATION_LANE_ROW_CLASS,
    buildAutomationLaneControlsProps,
    buildAutomationLaneGraphProps,
    buildAutomationLaneHeaderProps,
    buildAutomationLaneMenuProps,
    useAutomationLaneView,
} from './automationLaneRow/useAutomationLaneView';

type AutomationLaneRowProps = {
    lane: AutomationLane;
    trackColor: string;
    pixelsPerBeat: number;
    scrollX: number;
    containerWidth: number;
    onCollapse?: () => void;
};

export const AutomationLaneRow = ({
    lane,
    trackColor,
    pixelsPerBeat,
    scrollX,
    containerWidth,
    onCollapse,
}: AutomationLaneRowProps): ReactElement => {
    const state = useAutomationLaneState();
    const { view, currentValueRef } = useAutomationLaneView({
        lane,
        trackColor,
        pixelsPerBeat,
        scrollX,
        containerWidth,
    });
    const refs = useAutomationLaneRefs(lane.id);
    const { svgRef, rowRef } = refs;
    const interactions = buildAutomationLaneInteractions({
        lane,
        geometry: view.geometry,
        state,
        refs,
        isDrawMode: view.isDrawMode,
        snapValue: view.snapValue,
    });

    return (
        <div
            className={cn(AUTOMATION_LANE_ROW_CLASS, view.isDisabled && 'opacity-50')}
            style={{ height: LANE_HEIGHT }}
            role="group"
            aria-label={`${lane.parameterName} automation lane`}
            // eslint-disable-next-line jsx-a11y-x/no-noninteractive-tabindex -- handles keyboard events (arrow key point editing); tabIndex needed for focus
            tabIndex={0}
            aria-keyshortcuts="Enter ContextMenu Shift+F10"
            onKeyDown={interactions.handleKeyDown}
            onMouseDown={interactions.handleMouseDown}
            onContextMenu={interactions.handleContextMenu}
            ref={rowRef}
        >
            <AutomationLaneHeader
                {...buildAutomationLaneHeaderProps(lane, view)}
                currentValueRef={currentValueRef}
                onCollapse={onCollapse}
            />
            <AutomationLaneControls {...buildAutomationLaneControlsProps(lane, state, interactions)} />
            <AutomationLaneGraph
                {...buildAutomationLaneGraphProps({ lane, view, state, interactions })}
                svgRef={svgRef}
                isCollapsible={onCollapse !== undefined}
            />
            {state.contextMenu !== null ? (
                <AutomationContextMenu
                    {...buildAutomationLaneMenuProps(lane, state.contextMenu, state, interactions)}
                />
            ) : null}
        </div>
    );
};
