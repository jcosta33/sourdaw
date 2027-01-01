import { type Rgba, colorToRgba } from '#/utils/UI/signalInk';

import {
    type AutomationSubLaneRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../models/TimelineRenderModel';
import { AUTOMATION_SUB_LANE_HEIGHT, getAutomationSubLaneTop } from '../../models/TimelineTrackExtent';

import { thinMarkPixels } from './clipAppearance';
import { forEachInlineAutomationSegment, inlineAutomationColor } from './inlineAutomationEnvelope';
import { type TimelinePalette } from './timelinePalette';
import { AUTOMATION_LINE_CSS_PX } from './timelineRows';
import { type QuadBatch } from './webGpuQuadBatch';

export function createWebGpuInlineAutomationPass(
    model: TimelineRenderModel,
    { width, height, dpr }: { width: number; height: number; dpr: number },
    batch: QuadBatch,
    palette: TimelinePalette
) {
    const rows: { lane: AutomationSubLaneRenderModel; top: number }[] = [];

    function collectTrackRows(track: TrackRenderModel, trackTop: number): void {
        const variationCount = track.variationLanes?.length ?? 0;
        for (const [laneIndex, lane] of (track.automationLanes ?? []).entries()) {
            const top = trackTop + getAutomationSubLaneTop(track.height, variationCount, laneIndex) * dpr;
            const bottom = top + AUTOMATION_SUB_LANE_HEIGHT * dpr;
            if (bottom <= 0 || top >= height) {
                continue;
            }
            rows.push({ lane, top });
        }
    }

    function drawBackings(): void {
        for (const { top } of rows) {
            batch.ink(palette.lane.rgba);
            batch.rect(0, top, width, top + AUTOMATION_SUB_LANE_HEIGHT * dpr);
            batch.ink(palette.rowLine.rgba);
            batch.rect(0, top, width, top + thinMarkPixels(dpr));
        }
    }

    /** Shares `availableQuads` between the envelopes, one quad per segment. */
    function drawEnvelopes(availableQuads: number): void {
        const maxSegments = rows.length > 0 ? Math.floor(availableQuads / rows.length) : 0;
        if (maxSegments <= 0) {
            return;
        }
        for (const { lane, top } of rows) {
            const color: Rgba = colorToRgba(inlineAutomationColor(lane, palette));
            batch.ink(color);
            batch.lineWidth(AUTOMATION_LINE_CSS_PX * dpr);
            forEachInlineAutomationSegment(lane, model, { width: width / dpr, maxSegments }, (from, to) => {
                batch.line(from.x * dpr, top + from.y * dpr, to.x * dpr, top + to.y * dpr);
            });
        }
    }

    return { collectTrackRows, drawBackings, drawEnvelopes };
}
