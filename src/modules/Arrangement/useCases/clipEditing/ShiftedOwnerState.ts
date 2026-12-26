import { type TempoSourceClock } from '#/modules/Transport/stores';

import { type ClipSnapshot } from '../../events/arrangementClipSnapshots';
import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';
import { type TakeLane } from '../../models/TakeLane';
import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip, type Track } from '../../stores/trackStore';

export type LocatedClip = { owningTrackId: string; clip: ClipSnapshot & Pick<Clip, 'loopOriginBeat'> };

/**
 * Replayed clip snapshots carry the clip's name on the shipped flows, though
 * the minimal LocatedClip snapshot type does not declare it. Read it only
 * when the runtime value actually has a string name.
 */
export function readLocatedClipName(clip: LocatedClip['clip']): string | null {
    if ('name' in clip && typeof clip.name === 'string') {
        return clip.name;
    }
    return null;
}

export type ShiftedOwnerState = {
    clips: readonly LocatedClip[];
    lanes: readonly ClipAutomationLaneSnapshot[];
    tracks: readonly Track[] | null;
    /**
     * Clip names held by the alternatives inactive when the replay prefix was
     * captured. Projection does not model alternative changes, so a prefix
     * whose complete track snapshot is gone still reads them here instead of
     * mistaking the active clips for everything the project holds.
     */
    inactiveAlternativeClipNames: readonly string[];
    takeLanes: readonly TakeLane[];
    clock: TempoSourceClock;
    timeline: TempoTimeline;
};
