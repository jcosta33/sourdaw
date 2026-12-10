import { getBarAtBeat, getBarStartBeat } from '#/modules/Transport/useCases';

import { type TimelineEditPorts } from '../../../transformers/llmActionStrategies/timelineEditStrategy';

import { resolveProjectRange } from './resolveProjectRange';

/** The musical range law and the meter map, as the pure timeline-edit strategy reads them. */
export const timelineEditPorts: TimelineEditPorts = {
    resolveRange: (range, context) => {
        const resolution = resolveProjectRange(range, context);
        if (resolution.kind !== 'resolved') {
            return resolution.reason;
        }
        return { startBeat: resolution.startBeat, endBeat: resolution.endBeat };
    },
    measureBarsFrom: (atBeat, bars) => {
        const { bar } = getBarAtBeat(atBeat);
        const endBeat = getBarStartBeat(bar + bars);
        return endBeat === null ? null : endBeat - atBeat;
    },
};
