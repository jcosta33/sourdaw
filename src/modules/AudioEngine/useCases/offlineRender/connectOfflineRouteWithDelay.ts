import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

/**
 * Connect an offline audio edge directly when `delaySeconds <= 0`, or through
 * a `DelayNode` sized to at least 1 s when `delaySeconds > 0`. Returns the
 * inserted `DelayNode` (or `undefined` when direct) so callers can rewire or
 * disconnect without inventing a second tracking convention.
 */
export function connectOfflineRouteWithDelay(params: {
    context: OfflineAudioContext;
    source: AudioNode;
    destination: AudioNode;
    delaySeconds: number;
    sum?: ReturnType<typeof offlineDeterministicSum>;
}): DelayNode | undefined {
    const { context, source, destination, delaySeconds } = params;
    const sum = params.sum ?? offlineDeterministicSum(context);
    if (!Number.isFinite(delaySeconds) || delaySeconds <= 0) {
        sum.connect(source, destination);
        return undefined;
    }
    const delayNode = context.createDelay(Math.max(1, delaySeconds));
    delayNode.delayTime.value = delaySeconds;
    source.connect(delayNode);
    sum.connect(delayNode, destination);
    return delayNode;
}
