import { getAutomationLaneCeiling } from '#/modules/Automation/useCases';

import { type AutomationLane } from '../../../../models/AutomationViewTypes';
import { formatParameterRange, formatParameterValue } from '../../../helpers/automationLaneConstants';

import { type LaneGeometry } from './rowGeometry';

/** The parts of an open lane's graph that the heading and the controls lie over. */
export type LaneOverlayArea = { left: number; right: number; top: number; bottom: number };

export type LaneOverlayAreasInput = {
    width: number;
    lane: AutomationLane;
    geometry: LaneGeometry;
    parameterUnit: string | undefined;
    currentValue: number | null;
    isDrawMode: boolean;
    isCollapsible: boolean;
    selectedCount: number;
};

const ROW_TOP = 4;
const ROW_HEIGHT = 20;
const SIDE_INSET = 8;

const HEADING_GAP = 6;
const HEADING_BUTTON_WIDTH = 20;
const COLOR_DOT_WIDTH = 8;
const BADGE_PADDING = 14;
const BADGE_CHARACTER_WIDTH = 6.2;
/** The capitals run wider than the estimate for one character. */
const DRAW_TEXT_WIDTH = 33;

const CONTROLS_WIDTH = 64;
const SELECTION_CHARACTER_WIDTH = 4.5;
/** The selection count's margin and the gap after it. */
const SELECTION_SPACING = 6;

const badgeWidth = (text: string): number => text.length * BADGE_CHARACTER_WIDTH + BADGE_PADDING;

/** Places in the lane's range whose text covers its longest forms: both ends, and fractions with long decimals. */
const VALUE_PROBES = [0, 1 / 999, 1 / 99, 1 / 9, 1 / 3, 2 / 3, 1];

/** The header's value changes during playback without a render, so room is kept for the widest one. */
const widestValueText = (lane: AutomationLane, parameterUnit: string | undefined): string => {
    const parameterRange = { minValue: lane.minValue, maxValue: lane.maxValue };
    const span = getAutomationLaneCeiling(lane) - lane.minValue;
    let widest = '';
    for (const probe of VALUE_PROBES) {
        const value = lane.minValue + span * probe;
        const text = formatParameterValue(value, lane.parameterId, parameterUnit, parameterRange);
        if (text.length > widest.length) {
            widest = text;
        }
    }
    return widest;
};

const headingWidth = ({
    lane,
    geometry,
    parameterUnit,
    currentValue,
    isDrawMode,
    isCollapsible,
}: LaneOverlayAreasInput): number => {
    const parameterRange = { minValue: lane.minValue, maxValue: lane.maxValue };
    const widths = [COLOR_DOT_WIDTH, badgeWidth(lane.parameterName)];
    if (isCollapsible) {
        widths.push(HEADING_BUTTON_WIDTH);
    }
    if (currentValue !== null) {
        widths.push(badgeWidth(widestValueText(lane, parameterUnit)));
    }
    if (isDrawMode) {
        widths.push(DRAW_TEXT_WIDTH + BADGE_PADDING);
    }
    if (geometry.isYZoomed) {
        const range = formatParameterRange(geometry.vMin, geometry.vMax, lane.parameterId, {
            unit: parameterUnit,
            parameterRange,
        });
        widths.push(badgeWidth(`Y:${range}`));
    }
    let total = HEADING_GAP * (widths.length - 1);
    for (const width of widths) {
        total += width;
    }
    return total;
};

const controlsWidth = (selectedCount: number): number => {
    if (selectedCount === 0) {
        return CONTROLS_WIDTH;
    }
    const text = `${selectedCount} sel`;
    return CONTROLS_WIDTH + text.length * SELECTION_CHARACTER_WIDTH + SELECTION_SPACING;
};

export const buildLaneOverlayAreas = (input: LaneOverlayAreasInput): LaneOverlayArea[] => {
    const row = { top: ROW_TOP, bottom: ROW_TOP + ROW_HEIGHT };
    const controlsRight = input.width - SIDE_INSET;
    return [
        { ...row, left: SIDE_INSET, right: SIDE_INSET + headingWidth(input) },
        { ...row, left: controlsRight - controlsWidth(input.selectedCount), right: controlsRight },
    ];
};
