import { type TakeLane } from '../../models/TakeLane';
import { type Clip } from '../../models/Track';

import { resolveEffectiveCompRegions } from './resolveEffectiveCompRegions';

export function hasAudibleCompProgramme(compLane: TakeLane | undefined, clips: readonly Clip[]): boolean {
    if (!compLane) {
        return false;
    }
    return (
        compLane.activeCompRegions.length > 0 ||
        (compLane.baseGapAudioSources?.length ?? 0) > 0 ||
        resolveEffectiveCompRegions(compLane, clips).length > 0
    );
}
