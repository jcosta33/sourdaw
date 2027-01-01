import { type AppAction } from './handlerContract';

/** Returns true when `action` edits the audio or MIDI routing of `trackId`. */
export function isRoutingEditTargetingTrack(action: AppAction, trackId: string): boolean {
    return (
        (action.type === 'setTrackOutput' ||
            action.type === 'addSend' ||
            action.type === 'removeSend' ||
            action.type === 'setSend' ||
            action.type === 'setMidiOutput' ||
            action.type === 'clearMidiOutput' ||
            action.type === 'restoreMidiOutput') &&
        action.payload.trackId === trackId
    );
}
