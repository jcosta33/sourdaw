import { type Track } from '#/modules/Arrangement/stores';

import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';

import { carriedEngineHostedStripIds } from './carriedEngineHostedStripIds';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

/**
 * The compensation a live automation pass places a strip's writes at: the
 * delay the session's programme placed that strip's clips at, else the one
 * the engine-hosted set the session claimed implies (a bus holds no clips, so
 * the programme names no delay for it). The writer reads the same delay to
 * wrap what it pushes past the loop end, so both read it here.
 */
export function liveAutomationCompensationDelay(stripTracks: readonly Track[]): (stripId: string) => number {
    const hostedStripIds = carriedEngineHostedStripIds(nativeLiveGraphSession.carriedStripIds, stripTracks);
    return (stripId) =>
        nativeLiveGraphSession.compensationDelaysByStripId.get(stripId) ??
        getCompensationDelay(stripId, undefined, hostedStripIds);
}
