import { type AudioGraphParameterTarget } from '../../models/AudioGraphBackend';

import { liveAutomationTargetKey as targetKey } from './liveAutomationTargetKey';
import { type LiveAutomationWriterPass, type LiveAutomationWriterTarget } from './nativeLiveAutomationWriterState';

type Projection = NonNullable<LiveAutomationWriterPass['inputs']['pending']>;

function changedBaseSends(
    pass: LiveAutomationWriterPass,
    projection: Projection,
    changed: ReadonlyMap<string, AudioGraphParameterTarget>
) {
    const curveTargets = projection.reference.slice();
    if (projection.loop) {
        curveTargets.push(...projection.loop);
    }
    const automated = new Set(
        curveTargets
            .filter((slot) => slot.target.kind === 'track-send-level' && slot.writes.length > 0)
            .map((slot) => targetKey(slot.target))
    );
    const result = [];
    for (const [send, value] of projection.sendLevels) {
        const target = { kind: 'track-send-level', trackId: send.trackId, busId: send.busId } as const;
        const key = targetKey(target);
        if (!automated.has(key) && (value !== pass.inputs.sendLevels.get(send) || changed.has(key))) {
            result.push({ target, key, value });
        }
    }
    return result;
}

function stageManualSendTargets(
    sendLevels: ReturnType<typeof changedBaseSends>,
    fresh: LiveAutomationWriterTarget[],
    sendTime: number
): ReadonlyMap<string, AudioGraphParameterTarget> {
    const freshKeys = new Set(fresh.map(({ target }) => targetKey(target)));
    const manualSends = new Map<string, AudioGraphParameterTarget>();
    for (const { target, key, value } of sendLevels) {
        if (!freshKeys.has(key)) {
            manualSends.set(key, target);
            // A zero-frame Replace sets the level and cancels the old tail in one slot.
            fresh.push({
                target,
                writes: [{ shape: 'ramp-to', startTime: sendTime, landTime: sendTime, value }],
                queued: [],
                cursor: 0,
            });
        }
    }
    return manualSends;
}

export function planNativeLiveSendTargetRefresh({
    pass,
    projection,
    changed,
    positionSeconds,
}: Readonly<{
    pass: LiveAutomationWriterPass;
    projection: Projection;
    changed: Map<string, AudioGraphParameterTarget>;
    positionSeconds: number;
}>): Readonly<{
    fresh: LiveAutomationWriterTarget[];
    manualSends: ReadonlyMap<string, AudioGraphParameterTarget>;
}> {
    const sendLevels = changedBaseSends(pass, projection, changed);
    for (const { key, target } of sendLevels) {
        changed.set(key, target);
    }
    const span = { ...pass.inputs.referenceSpan, startSeconds: positionSeconds };
    const fresh = changed.size > 0 ? pass.inputs.readTargets(span) : [];
    // A pending edit reaching the engine after a wrap must still be due.
    const sendTime = Math.min(positionSeconds, pass.inputs.loopSpan?.startSeconds ?? positionSeconds);
    return { fresh, manualSends: stageManualSendTargets(sendLevels, fresh, sendTime) };
}
