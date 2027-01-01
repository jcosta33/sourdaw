import { preferencesStore } from '#/modules/Preferences/stores';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type ZeroCrossingPosition } from '../../services/snapSplitBeatToZeroCrossing';
import { type Clip } from '../../stores/trackStore';
import { resolveZeroCrossingPosition } from '../timelineInteractions/snapToZeroCrossing';

export function resolveSplitPosition(clip: Clip, beat: number, timeline: TempoTimeline): ZeroCrossingPosition {
    if (preferencesStore.value?.snapToZeroCrossing === false) {
        return { beat };
    }

    return resolveZeroCrossingPosition(clip, beat, timeline);
}
