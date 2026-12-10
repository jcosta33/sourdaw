import { type Clip } from '../../models/Track';

import { planStartTrim } from './planStartTrim';

/** The head a trim of the start leaves, from the writer's own law. */
export function trimmedStartBeat(clip: Clip, newStartBeat: number): number {
    if (!Number.isFinite(newStartBeat)) {
        return clip.startBeat;
    }
    const plan = planStartTrim(clip, newStartBeat, undefined, undefined, undefined);
    if (plan === null || plan === 'refused') {
        return clip.startBeat;
    }
    return plan.clip.startBeat;
}
