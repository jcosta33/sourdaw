import { type AppAction } from '#/utils/handlerContract';

import { type Clip } from '../../models/Track';

type TrimClipStartPayload = Extract<AppAction, { type: 'trimClipStart' }>['payload'];

/** A recorded pre-anchor leftward trim that the fresh left-reveal mint would otherwise capture. */
function isLegacyLeftwardAnchorlessTrim(payload: TrimClipStartPayload, clip: Clip): boolean {
    return (
        clip.type === 'midi' &&
        clip.loopEnabled === true &&
        clip.loopOriginBeat === undefined &&
        payload.newStartBeat < clip.startBeat
    );
}

/**
 * The anchor a start trim writes: the exact one a recorded leg carries, else the
 * request's own. A recorded keyless leftward trim of a legacy looped MIDI clip
 * stays anchorless instead of minting at the revealed start.
 */
export function readStartTrimAnchorWrite(
    payload: TrimClipStartPayload,
    clip: Clip | undefined,
    recorded: boolean
): number | null | undefined {
    const anchor = payload.appliedLoopOriginBeat === undefined ? payload.loopOriginBeat : payload.appliedLoopOriginBeat;
    if (anchor !== undefined || !recorded) {
        return anchor;
    }
    if (!clip || !isLegacyLeftwardAnchorlessTrim(payload, clip)) {
        return anchor;
    }
    return null;
}
