import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

/** The layer region copy in words, or `null` until its scope facts are materialized. */
export function describeExactAdjustmentRegion(
    action: Extract<AppAction, { type: 'addAdjustmentRegion' }>,
    context: ProjectContext
): string | null {
    if (
        !action.payload.expectedLayer ||
        !action.payload.sourceRegionId ||
        !action.payload.sourceSection ||
        !action.payload.targetSection
    ) {
        return null;
    }
    const sourceRegion = action.payload.expectedLayer.regions.find(
        (region) => region.id === action.payload.sourceRegionId
    );
    const tracks = (action.payload.expectedTracks ?? [])
        .map((track) => `"${formatContextTrackName(track.trackId, context) ?? track.trackName}"`)
        .join(', ');
    if (!sourceRegion) {
        return null;
    }
    return `Copy ${action.payload.expectedLayer.effectType} layer "${action.payload.expectedLayer.name}" on ${tracks} from "${action.payload.sourceSection.name}" beats ${String(sourceRegion.startBeat)}–${String(sourceRegion.endBeat)} to "${action.payload.targetSection.name}" beats ${String(action.payload.startBeat)}–${String(action.payload.endBeat)}, blend ${String(action.payload.blend ?? 1)}, fades ${String(action.payload.fadeInBeats ?? 0.25)}/${String(action.payload.fadeOutBeats ?? 0.25)} beats; preserve layer parameters and mix`;
}
