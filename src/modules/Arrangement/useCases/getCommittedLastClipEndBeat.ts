import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

import { getArrangementEndBeat } from '../models/ArrangementEnd';
import { sanitizeTrackSnapshot } from '../stores/trackSnapshotDecode';

export function getCommittedLastClipEndBeat(): number {
    const root = getCrdtDoc<{ tracks?: unknown }>('root');
    const snapshot = sanitizeTrackSnapshot(root?.tracks);
    return getArrangementEndBeat(snapshot.tracks);
}
