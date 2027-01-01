import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import { applyNativeHostedParameterTouch } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { createHostedTouchAutomationRecording, findEnabledTrackAutomationLane } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import {
    isExternalPluginEditorActivationCurrent,
    observeExternalPluginEditorTouches,
} from '#/modules/PluginHost/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

type Touch = Parameters<Parameters<typeof observeExternalPluginEditorTouches>[0]>[0];
type Command = Parameters<typeof applyNativeHostedParameterTouch>[0];
type Target = Command['target'];
type Recorder = NonNullable<ReturnType<typeof createHostedTouchAutomationRecording>>;
type Current = {
    event: Touch;
    target: Target;
    laneId: string;
    retired?: true;
    root: string;
    status: 'held' | 'refused' | 'unobserved';
    owesNativeRetirement: boolean;
    finishRefused?: true;
    recorder?: Recorder;
};
type QueuedTouch = { event: Touch; synthetic: boolean };
type Actor = {
    queue: QueuedTouch[];
    retired?: Touch;
    current?: Current;
    draining: Promise<void> | null;
    saturated: boolean;
};
const MAX_PENDING_EVENTS = 128;

function sameGesture(left: Touch, right: Touch): boolean {
    return left.generation === right.generation && left.gesture === right.gesture;
}

function findTrackTarget(
    track: NonNullable<typeof trackStore.value>['tracks'][number],
    event: Touch,
    laneId?: string
): { target: Target; laneId: string } | undefined {
    if (track.frozen || track.disabled) {
        return undefined;
    }
    const device = track.devices.find((candidate) => candidate.externalInstanceId === event.instanceId);
    if (!device || device.bypassed) {
        return undefined;
    }
    const parameterId = String(event.parameterId);
    const laneParameter = `${device.id}:${parameterId}`;
    const lane = findEnabledTrackAutomationLane(track.id, laneParameter, laneId);
    if (!lane) {
        return undefined;
    }
    return {
        target: { kind: 'device-parameter', trackId: track.id, deviceId: device.id, parameterId },
        laneId: lane.id,
    };
}

function findTarget(event: Touch): { target: Target; laneId: string } | undefined {
    if (!transportStore.value?.isPlaying) {
        return undefined;
    }
    for (const track of trackStore.value?.tracks ?? []) {
        if (track.automationMode !== 'touch') {
            continue;
        }
        const target = findTrackTarget(track, event);
        if (target) {
            return target;
        }
    }
    return undefined;
}

function command(current: Current, operation: 'acquire' | 'write' | 'release', value?: number): Command {
    const identity = {
        kind: 'hosted-parameter-touch' as const,
        target: current.target,
        instanceId: current.event.instanceId,
        generation: current.event.generation,
        gesture: current.event.gesture,
    };
    if (operation === 'release') {
        return { ...identity, operation };
    }
    if (value === undefined) {
        throw new Error('A hosted Touch value is required');
    }
    return { ...identity, operation, value };
}

function sourceEligible(current: Current): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === current.target.trackId);
    const admission = track && findTrackTarget(track, current.event, current.laneId);
    return (
        !current.retired &&
        captureProjectRootIdentity() === current.root &&
        admission?.target.trackId === current.target.trackId &&
        admission.target.deviceId === current.target.deviceId &&
        admission.laneId === current.laneId &&
        isExternalPluginEditorActivationCurrent(current.event.instanceId, current.event.generation)
    );
}

function sourceCurrent(current: Current): boolean {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === current.target.trackId);
    return sourceEligible(current) && transportStore.value?.isPlaying === true && track?.automationMode === 'touch';
}

function report(reason: string): void {
    logger.warn(reason);
    notifyUser(`Plugin Touch automation: ${reason}`, 'warning');
}

async function finishRecording(current: Current, deliberate: boolean): Promise<boolean> {
    if (!current.recorder) {
        return true;
    }
    if (!deliberate || !sourceCurrent(current)) {
        await current.recorder.discard();
        return true;
    }
    let committed: boolean;
    try {
        committed = await current.recorder.release();
    } catch (error) {
        current.finishRefused = true;
        current.status = 'unobserved';
        logger.warn(String(error));
        report(
            'The recording finish could not be confirmed and return to automation is suspended. Stop playback or change automation mode to cancel the pending gesture.'
        );
        return false;
    }
    if (committed) {
        return true;
    }
    current.finishRefused = true;
    current.status = 'unobserved';
    report(
        'The pending ride was not saved and return to automation is suspended. Stop playback or change automation mode to cancel the unsaved ride.'
    );
    return false;
}

async function terminate(current: Current, deliberate: boolean): Promise<boolean> {
    if (deliberate && current.finishRefused) {
        return false;
    }
    if (!(await finishRecording(current, deliberate))) {
        return false;
    }
    if (!current.owesNativeRetirement || captureProjectRootIdentity() !== current.root) {
        return true;
    }
    const result = await applyNativeHostedParameterTouch(
        command(current, 'release'),
        () => captureProjectRootIdentity() === current.root
    );
    if (result.disposition === 'unobserved') {
        report(
            'The native return to automation could not be confirmed. The target remains held until its owner is resolved.'
        );
    } else if (result.disposition === 'refused' && (!('ownership' in result) || result.ownership !== 'none')) {
        report(result.reason);
    }
    return true;
}

async function consumeTerminal(actor: Actor, event: Touch, synthetic: boolean): Promise<void> {
    if (!synthetic && actor.retired && sameGesture(actor.retired, event)) {
        actor.retired = undefined;
    }
    if (!actor.current || !sameGesture(actor.current.event, event)) {
        return;
    }
    const current = actor.current;
    actor.current = undefined;
    if (await terminate(current, event.kind === 'release')) {
        return;
    }
    if (sourceCurrent(current)) {
        actor.current = current;
    } else {
        await terminate(current, false);
    }
}

type Accepted = Extract<Awaited<ReturnType<typeof applyNativeHostedParameterTouch>>, { disposition: 'applied' }>;
type ValueTouch = Extract<Touch, { kind: 'value' }>;

async function recordAcceptedSample(
    actor: Actor,
    current: Current,
    event: ValueTouch,
    result: Accepted
): Promise<void> {
    if (!result.isCurrent || !sourceCurrent(current)) {
        current.status = 'unobserved';
        report('The native sample did not retain its recording authority.');
        return;
    }
    const target = current.target;
    current.recorder ??= createHostedTouchAutomationRecording(
        target.trackId,
        `${target.deviceId}:${target.parameterId}`,
        current.laneId,
        result.isCurrent
    );
    if (!current.recorder || !(await current.recorder.sample(event.value, result.beat, result.loopWraps))) {
        actor.retired = current.event;
        await terminate(current, false);
        actor.current = undefined;
    }
}

function admitsGesture(actor: Actor, event: ValueTouch): boolean {
    const latest = actor.retired ?? actor.current?.event;
    if (!latest) {
        return true;
    }
    if (event.generation === latest.generation && event.gesture <= latest.gesture) {
        return actor.retired === undefined && event.gesture === latest.gesture;
    }
    if (!isExternalPluginEditorActivationCurrent(event.instanceId, event.generation)) {
        return false;
    }
    actor.retired = undefined;
    return true;
}

async function consumeValue(actor: Actor, event: ValueTouch): Promise<void> {
    if (!admitsGesture(actor, event)) {
        return;
    }
    if (actor.current && !sameGesture(actor.current.event, event)) {
        const previous = actor.current;
        actor.current = undefined;
        await terminate(previous, false);
    }
    const admission = findTarget(event);
    if (!admission || !isExternalPluginEditorActivationCurrent(event.instanceId, event.generation)) {
        return;
    }
    const acquiring = actor.current === undefined;
    const current: Current = actor.current ?? {
        event,
        target: admission.target,
        laneId: admission.laneId,
        root: captureProjectRootIdentity(),
        status: 'held',
        owesNativeRetirement: false,
    };
    actor.current = current;
    if (current.status !== 'held') {
        return;
    }
    const result = await applyNativeHostedParameterTouch(
        command(current, acquiring ? 'acquire' : 'write', event.value),
        () => sourceCurrent(current)
    );
    if (acquiring) {
        current.owesNativeRetirement = result.disposition !== 'refused';
    }
    if (result.disposition !== 'applied') {
        current.status = result.disposition;
        if (current.recorder) {
            await current.recorder.discard();
            current.recorder = undefined;
        }
        report(result.reason);
        return;
    }
    await recordAcceptedSample(actor, current, event, result);
}

async function consume(actor: Actor, queued: QueuedTouch): Promise<void> {
    const event = queued.event;
    if (event.kind === 'value') {
        await consumeValue(actor, event);
    } else {
        await consumeTerminal(actor, event, queued.synthetic);
    }
}

function appendEvent(actor: Actor, event: Touch, synthetic: boolean): void {
    if (event.kind !== 'value') {
        actor.saturated = false;
    }
    const last = actor.queue.at(-1);
    if (event.kind === 'value' && last?.event.kind === 'value' && sameGesture(last.event, event)) {
        actor.queue[actor.queue.length - 1] = { event, synthetic };
    } else {
        actor.queue.push({ event, synthetic });
    }
    if (actor.queue.length > MAX_PENDING_EVENTS) {
        actor.saturated = true;
        const cancelled = actor.current?.event ?? event;
        actor.retired = cancelled;
        actor.queue = [{ event: { ...cancelled, kind: 'cancel' }, synthetic: true }];
        report('The editor event backlog exceeded its bound; the pending ride was cancelled.');
    }
}

async function drain(actor: Actor, onDrained: () => void): Promise<void> {
    try {
        while (actor.queue.length > 0) {
            const next = actor.queue.shift();
            if (next) {
                await consume(actor, next);
            }
        }
    } catch (error) {
        report(String(error));
        if (actor.current) {
            const current = actor.current;
            actor.current = undefined;
            actor.retired = current.event;
            await terminate(current, false);
        }
        actor.queue = [];
    } finally {
        onDrained();
    }
}

function reconcileSources(actors: Map<string, Actor>, enqueue: (event: Touch, synthetic: boolean) => void): void {
    for (const [key, actor] of actors) {
        if (
            actor.retired &&
            !isExternalPluginEditorActivationCurrent(actor.retired.instanceId, actor.retired.generation)
        ) {
            actor.retired = undefined;
            if (!actor.current && !actor.draining) {
                actors.delete(key);
            }
        }
        if (actor.current && !sourceCurrent(actor.current)) {
            if (!sourceEligible(actor.current)) {
                actor.current.retired = true;
                actor.current.recorder?.retire();
            }
            enqueue({ ...actor.current.event, kind: 'cancel' }, true);
        }
    }
}

export function initHostedPluginTouchRecording(): () => Promise<void> {
    const actors = new Map<string, Actor>();
    let disposed = false;
    function enqueue(event: Touch, synthetic = false): void {
        if (disposed) {
            return;
        }
        const key = JSON.stringify([event.instanceId, event.parameterId]);
        const actor: Actor = actors.get(key) ?? { queue: [], draining: null, saturated: false };
        actors.set(key, actor);
        if (actor.saturated && event.kind === 'value') {
            return;
        }
        if (synthetic) {
            actor.retired = event;
        }
        appendEvent(actor, event, synthetic);
        if (actor.draining) {
            return;
        }
        actor.draining = drain(actor, () => {
            actor.draining = null;
            if (!actor.current && !actor.saturated && !actor.retired) {
                actors.delete(key);
            }
        });
        void actor.draining.catch((error: unknown) => report(String(error)));
    }
    const unobserve = observeExternalPluginEditorTouches(enqueue);
    const retireLostSources = () => reconcileSources(actors, enqueue);
    const subscriptions = [
        trackStore.subscribe(retireLostSources),
        transportStore.subscribe(retireLostSources),
        automationStore.subscribe(retireLostSources),
    ];
    return async () => {
        unobserve();
        for (const unsubscribe of subscriptions) {
            unsubscribe();
        }
        for (const actor of actors.values()) {
            if (actor.current) {
                actor.current.retired = true;
                actor.current.recorder?.retire();
                enqueue({ ...actor.current.event, kind: 'cancel' }, true);
            }
        }
        disposed = true;
        const drains: Promise<void>[] = [];
        for (const actor of actors.values()) {
            if (actor.draining) {
                drains.push(actor.draining);
            }
        }
        await Promise.all(drains);
        for (const actor of actors.values()) {
            if (actor.current) {
                await terminate(actor.current, false);
                actor.current = undefined;
            }
        }
        actors.clear();
    };
}
