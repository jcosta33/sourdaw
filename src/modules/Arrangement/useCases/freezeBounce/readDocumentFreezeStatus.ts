import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { type Track } from '../../stores/trackStore';

/**
 * The freeze status the root document itself holds for a track, undefined when it holds no such track.
 * The track store can still show a running freeze's own uncommitted freezing write after an inbound
 * change overwrote that field, so only the document says what a collaborator left the track in.
 */
export function readDocumentFreezeStatus(trackId: string): Track['freezeState']['status'] | undefined {
    const document = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    return document?.tracks.tracks.find((track) => track.id === trackId)?.freezeState.status;
}
