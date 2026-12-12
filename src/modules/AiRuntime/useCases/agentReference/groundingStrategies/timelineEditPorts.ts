import { type TimelineEditPorts } from '../../../transformers/llmActionStrategies/timelineEditStrategy';

import { resolveProjectRange } from './resolveProjectRange';

/** The musical range law, as the pure timeline-edit strategy reads it. */
export const timelineEditPorts: TimelineEditPorts = {
    resolveRange: (range, context) => {
        const resolution = resolveProjectRange(range, context);
        if (resolution.kind !== 'resolved') {
            return resolution.reason;
        }
        return { startBeat: resolution.startBeat, endBeat: resolution.endBeat };
    },
};
