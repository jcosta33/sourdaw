import { type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';

import { declareRegisteredStateInBuffer } from './declareRegisteredStateInBuffer';
import { type DetachedOverdubClip } from './detachPendingOverdubPass';
import { planOverdubControllers } from './planOverdubControllers';

export function planOverdubPass(pass: readonly DetachedOverdubClip[]): OverdubControllerRowsSnapshot[] {
    const clips: OverdubControllerRowsSnapshot[] = [];
    for (const { clip, buffer } of pass) {
        declareRegisteredStateInBuffer({
            clipId: clip.id,
            buffer,
            takeStart: { cc: 0, pitchBend: 0 },
            seedRows: [],
        });
        const rows = planOverdubControllers({ clip, buffer });
        if (buffer.notes.length > 0 || rows.cc.length > 0 || rows.pitchBend.length > 0) {
            const clipRows: {
                clipId: string;
                notes?: typeof buffer.notes;
                cc: typeof rows.cc;
                pitchBend: typeof rows.pitchBend;
            } = {
                clipId: clip.id,
                cc: rows.cc,
                pitchBend: rows.pitchBend,
            };
            if (buffer.notes.length > 0) {
                clipRows.notes = [...buffer.notes];
            }
            clips.push(clipRows);
        }
    }
    return clips;
}
