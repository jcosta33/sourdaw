import { type AutomationStoreState } from '#/modules/Automation/stores';

import { getInlineAutomationRows } from '../models/InlineAutomationRows';
import { type Track } from '../models/Track';
import { type TimelineEditingState } from '../stores/timelineEditingStore';

import { getTimelineRowTracks } from './getTimelineRowTracks';

type InlineAutomationLaneIdsInput = {
    tracks: readonly Track[];
    lanes: AutomationStoreState['lanes'];
    editing: TimelineEditingState | null;
};

/** The automation lanes the timeline draws under its rows, whatever their panel `collapsed` flag says. */
export function getInlineAutomationLaneIds({
    tracks,
    lanes,
    editing,
}: InlineAutomationLaneIdsInput): ReadonlySet<string> {
    const rowTracks = getTimelineRowTracks(tracks, editing?.showHiddenTracks ?? false);
    const rows = getInlineAutomationRows(rowTracks, lanes, editing);
    return new Set([...rows.values()].flat().map((lane) => lane.id));
}
