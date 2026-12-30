import { useSyncExternalStore } from 'react';

import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { getPendingGainAutomationPreviewSource } from '#/modules/AiRuntime/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { preferencesStore } from '#/modules/Preferences/stores';

import {
    AUTOMATION_SUB_LANE_HEIGHT,
    getAutomationSubLaneTop,
    getRenderedTrackTops,
} from '../../models/TimelineTrackExtent';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { trackStore } from '../../stores/trackStore';
import { buildTimelineRenderModel } from '../../useCases/buildTimelineRenderModel';
import { forEachInlineAutomationSegment } from '../renderers/inlineAutomationEnvelope';

const source = getPendingGainAutomationPreviewSource();

function placePreviewRow(
    rows: ReturnType<typeof buildTimelineRenderModel>['tracks'],
    preview: NonNullable<ReturnType<typeof source.getSnapshot>>,
    scrollY: number
) {
    const rowIndex = rows.findIndex((row) => row.id === preview.trackId);
    const row = rows[rowIndex];
    const rowTop = getRenderedTrackTops(rows)[rowIndex];
    if (row === undefined || rowTop === undefined) {
        return null;
    }

    const lanes = row.automationLanes ?? [];
    const laneIndex = lanes.findIndex((lane) => lane.id === preview.laneId);
    const lane = lanes[laneIndex];
    if (lane === undefined || lane.parameterId !== 'gain') {
        return null;
    }

    const top = rowTop + getAutomationSubLaneTop(row.height, row.variationLanes?.length ?? 0, laneIndex) - scrollY;
    return { lane, top };
}

export const PendingGainAutomationOverlay = () => {
    const preview = useSyncExternalStore(source.subscribeReact, source.getSnapshot);
    const view = useStoreSelector(timelineViewStore, (state) => state);
    useStore(trackStore);
    const editing = useStore(timelineEditingStore);
    const lanes = useStoreSelector(automationStore, (state) => state?.lanes ?? null);
    const heightMode = useStoreSelector(preferencesStore, (state) => state?.trackHeight ?? 'normal');
    const width = view?.viewportWidth ?? 0;
    if (preview === null || view === null || width <= 0) {
        return null;
    }

    const rows = buildTimelineRenderModel({ editing, lanes }, heightMode).tracks;
    const placement = placePreviewRow(rows, preview, view.scrollY);
    if (placement === null) {
        return null;
    }

    const { lane, top } = placement;
    let path = '';
    forEachInlineAutomationSegment(
        { ...lane, valueAtBeat: preview.valueAtBeat },
        { viewportStartBeat: view.scrollX / view.pixelsPerBeat, pixelsPerBeat: view.pixelsPerBeat },
        { width },
        (from, to) => {
            if (path === '') {
                path = `M ${from.x} ${from.y}`;
            }
            path += ` L ${to.x} ${to.y}`;
        }
    );
    return (
        <svg
            aria-hidden="true"
            data-testid="pending-gain-automation-overlay"
            className="absolute z-10 text-lit pointer-events-none"
            style={{ left: 0, top, width, height: AUTOMATION_SUB_LANE_HEIGHT, pointerEvents: 'none' }}
        >
            <path d={path} fill="none" stroke="currentColor" strokeWidth={2} strokeDasharray="4 3" />
        </svg>
    );
};
