import { type AppAction } from './handlerContract';

/** Returns true when `action` edits the output or sends of `trackId`. */
export function isRoutingEditTargetingTrack(action: AppAction, trackId: string): boolean {
    return (
        (action.type === 'setTrackOutput' ||
            action.type === 'addSend' ||
            action.type === 'removeSend' ||
            action.type === 'setSend') &&
        action.payload.trackId === trackId
    );
}
