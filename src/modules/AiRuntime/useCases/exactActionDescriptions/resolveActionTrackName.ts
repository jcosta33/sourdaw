import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext } from '../../models/ProjectContext';
import { formatContextTrackName } from '../plannedActionDescriptions/formatContextTrackName';

/** The name of a track in the snapshot or of a bus the same batch creates, else `'track'`. */
export function resolveActionTrackName(
    trackId: string,
    actions: readonly AppAction[],
    context: ProjectContext
): string {
    const existingName = formatContextTrackName(trackId, context);
    if (existingName !== null) {
        return existingName;
    }
    const created = actions.find((action) => action.type === 'createBus' && action.payload.busId === trackId);
    return created?.type === 'createBus' ? created.payload.name : 'track';
}
