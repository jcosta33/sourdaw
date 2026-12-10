import { isRecord } from '#/utils/structuralEquality';

import { timelineEditActionNames } from '../../../transformers/llmActionStrategies/timelineEditStrategy';

type PlannedCall = { name: string; arguments: Record<string, unknown> };

const METER_CHANGE_CALL_NAMES: readonly string[] = ['addTimeSignatureChange', 'removeTimeSignatureChange'];

const MOVED_BARS_REASON =
    'An earlier meter change in this request moves the bars after it; make one meter change per request or state the position in beats';

function statesPositionInBars(call: PlannedCall): boolean {
    const { range } = call.arguments;
    return isRecord(range) && (range.startBar !== undefined || range.barsBefore !== undefined);
}

/**
 * Grounding resolves a stated bar against the meter map as the project holds it, while the batch
 * validates a meter change against the changes the calls before it leave. A bar stated after an
 * earlier meter change of the same batch would therefore land on a different beat in the two, so
 * the call is refused rather than admitted at the wrong bar.
 */
export function getMeterChangeBarRejection(calls: readonly PlannedCall[], index: number): string | null {
    const call = calls[index];
    if (call === undefined || !timelineEditActionNames.some((name) => name === call.name)) {
        return null;
    }
    const followsMeterChange = calls.slice(0, index).some((earlier) => METER_CHANGE_CALL_NAMES.includes(earlier.name));
    return followsMeterChange && statesPositionInBars(call) ? MOVED_BARS_REASON : null;
}
