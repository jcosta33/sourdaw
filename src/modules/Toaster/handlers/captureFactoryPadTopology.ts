import { getAllTracks } from '#/modules/Arrangement/useCases';
import { type HandlerValidationContext } from '#/utils/handlerContract';

import { type ToasterFactoryKitAction } from '../events/toasterAppActions';
import { isToasterPadTrackId } from '../models/ToasterPadTrackId';
import { capturePadTopology } from '../useCases/capturePadTopology';

export function captureFactoryPadTopology(action: ToasterFactoryKitAction, context?: HandlerValidationContext) {
    if (
        !context?.actions.some(
            (sibling) =>
                sibling.type === 'renameTrack' &&
                sibling.payload.expectedName !== undefined &&
                isToasterPadTrackId(sibling.payload.trackId)
        )
    ) {
        return undefined;
    }
    const { trackId, deviceId } = action.payload;
    const tracks = getAllTracks();
    const children = tracks.filter((track) => track.parentId === trackId);
    const childIds = new Set(children.map((track) => track.id));
    const hasManagedRename = context?.actions.some(
        (sibling) =>
            sibling.type === 'renameTrack' &&
            sibling.payload.expectedName !== undefined &&
            isToasterPadTrackId(sibling.payload.trackId) &&
            childIds.has(sibling.payload.trackId)
    );
    if (!hasManagedRename) {
        return undefined;
    }
    return capturePadTopology(trackId, deviceId);
}
