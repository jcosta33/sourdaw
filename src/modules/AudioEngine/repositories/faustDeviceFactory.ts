/**
 * Repository: Faust DSP device node factory.
 *
 * Creates OfflineDeviceNode wrappers around Faust AudioWorkletNodes,
 * making them compatible with the device chain builder.
 *
 * Since Faust nodes are single AudioNodes that handle both input and output,
 * the wrapper simply uses the same node for inputNode and outputNode.
 */

import { type IFaustMonoWebAudioNode, type IFaustPolyWebAudioNode } from '@grame/faustwasm';

import { isOfflineFaustNoteTarget } from '#/infra/audioWorklet/offlineFaustNoteTargets';
import { logger } from '#/infra/logger/appLogger';

import { type OfflineDeviceNode } from './deviceNodeFactory';
import { createOfflineFaustNotePlan } from './offlineScheduler/createOfflineFaustNotePlan';
import { makeOfflineFrameScheduler, type ScheduleCall } from './offlineScheduler/makeOfflineFrameScheduler';

type FaustNode = IFaustMonoWebAudioNode | IFaustPolyWebAudioNode;

export type FaustDeviceNode = OfflineDeviceNode & {
    runtimeFailure?: Promise<never>;
};

type CreateFaustNode = (faustModuleId: string, ctx: BaseAudioContext) => Promise<FaustNode | null>;

type CreateFaustDeviceInput = {
    ctx: BaseAudioContext;
    faustModuleId: string;
    compileFaustDSP: (faustModuleId: string) => Promise<boolean>;
    createFaustNode: CreateFaustNode;
};

/**
 * Create a Faust device node for the device chain.
 *
 * Ensures the module is compiled, then creates an AudioWorkletNode.
 * Returns null if compilation or node creation fails — the chain builder
 * should skip this device gracefully.
 */
export async function createFaustDevice({
    ctx,
    faustModuleId,
    compileFaustDSP,
    createFaustNode,
}: CreateFaustDeviceInput): Promise<FaustDeviceNode | null> {
    const compiled = await compileFaustDSP(faustModuleId);
    if (!compiled) {
        logger.warn(`[FaustDevice] Failed to compile ${faustModuleId}`);
        return null;
    }

    const node = await createFaustNode(faustModuleId, ctx);
    if (!node) {
        logger.warn(`[FaustDevice] Failed to create node for ${faustModuleId}`);
        return null;
    }

    const paramAddressCache = buildParamAddressCache(node);

    const offlineContext =
        typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext ? ctx : undefined;
    const notePlan =
        offlineContext && isOfflineFaustNoteTarget(node) ? createOfflineFaustNotePlan(offlineContext, node) : undefined;
    const scheduleCall = offlineContext
        ? makeOfflineFrameScheduler(offlineContext)
        : makeLiveScheduler(ctx as AudioContext);
    const nodeKeyOn = resolveNodeKeyOn(node);
    const keyOnAvailable = notePlan !== undefined || nodeKeyOn !== undefined;

    return {
        inputNode: node,
        outputNode: node,
        nodes: [node],
        runtimeFailure: notePlan?.runtimeFailure,
        wamControls: {
            setParam: (name: string, value: number) => {
                const resolved = paramAddressCache.get(name) ?? name;
                try {
                    node.setParamValue(resolved, value);
                } catch (error) {
                    logger.warn(`[FaustDevice] Failed to set param ${resolved} to ${value}:`, error);
                }
            },
            scheduleParam: (name: string, value: number, time: number) => {
                if (!(node instanceof AudioWorkletNode)) {
                    return;
                }
                const resolved = paramAddressCache.get(name) ?? name;
                const targetParam = node.parameters.get(resolved);
                if (targetParam) {
                    targetParam.setValueAtTime(value, time);
                }
            },
            keyOnAvailable,
            keyOn: (channel: number, pitch: number, velocity: number, time?: number) => {
                if (notePlan) {
                    notePlan.schedule({ type: 'keyOn', channel, pitch, velocity }, time);
                } else if (nodeKeyOn) {
                    scheduleCall(time, () => nodeKeyOn(channel, pitch, velocity));
                }
            },
            keyOff: (channel: number, pitch: number, velocity: number, time?: number) => {
                if (notePlan) {
                    notePlan.schedule({ type: 'keyOff', channel, pitch, velocity }, time);
                } else if ('keyOff' in node) {
                    scheduleCall(time, () => node.keyOff(channel, pitch, velocity));
                }
            },
            destroy: () => {
                notePlan?.dispose();
                try {
                    node.destroy();
                } catch (error) {
                    logger.warn(`[FaustDevice] Failed to destroy node:`, error);
                }
            },
        },
    };
}

function resolveNodeKeyOn(node: FaustNode): ((channel: number, pitch: number, velocity: number) => void) | undefined {
    if (!('keyOn' in node) || typeof node.keyOn !== 'function') {
        return undefined;
    }
    return (channel, pitch, velocity) => node.keyOn(channel, pitch, velocity);
}

/**
 * Live scheduler: route note events through one sample-frame-sorted queue driven
 * by a single timer, instead of a per-call `setTimeout` (which imposes a ~4ms
 * minimum delay and reorders notes whose target times fall inside the same wake
 * jitter window). The queue is ordered by target time so a note-off never
 * overtakes the note-on it releases, and one shared timer wakes for the earliest
 * pending event and drains everything now due in order.
 */
function makeLiveScheduler(ctx: AudioContext): ScheduleCall {
    type Pending = { time: number; seq: number; call: () => void };
    const queue: Pending[] = [];
    let seqCounter = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function drain(): void {
        timer = null;
        const now = ctx.currentTime;
        // Fire everything at or before now, in queued (time, then arrival) order.
        while (queue.length > 0 && queue[0]!.time <= now) {
            const next = queue.shift()!;
            next.call();
        }
        scheduleWake();
    }

    function scheduleWake(): void {
        if (timer !== null || queue.length === 0) {
            return;
        }
        const waitMs = Math.max(0, (queue[0]!.time - ctx.currentTime) * 1000);
        timer = setTimeout(drain, waitMs);
    }

    return (time, call) => {
        if (time === undefined || time <= ctx.currentTime) {
            call();
            return;
        }

        const entry: Pending = { time, seq: seqCounter++, call };
        // Insert keeping the queue sorted by (time, arrival order) so events that
        // share a target frame fire in the order they were scheduled (on before
        // its matching off). Linear insert is fine: live note bursts are small.
        let lo = 0;
        let hi = queue.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            const probe = queue[mid]!;
            if (probe.time < time || (probe.time === time && probe.seq < entry.seq)) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        queue.splice(lo, 0, entry);

        // If this new event is now the earliest, re-arm the timer for it.
        if (lo === 0 && timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        scheduleWake();
    };
}

function buildParamAddressCache(node: FaustNode): Map<string, string> {
    const cache = new Map<string, string>();
    if (!(node instanceof AudioWorkletNode)) {
        return cache;
    }
    for (const [key] of node.parameters) {
        const bareName = key.split('/').pop();
        if (!bareName) {
            continue;
        }
        const existing = cache.get(bareName);
        if (existing !== undefined) {
            logger.warn(`[FaustDevice] Duplicate bare param "${bareName}" — keeping "${existing}", ignoring "${key}"`);
            continue;
        }
        cache.set(bareName, key);
    }
    return cache;
}
