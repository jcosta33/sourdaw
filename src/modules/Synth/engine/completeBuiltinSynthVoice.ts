import { logger } from '#/infra/logger/appLogger';

import { type createBuiltinSynthVoiceFollower } from './builtinSynthVoiceFollower';

type Input = { ctx: BaseAudioContext; startTime: number; monitoredPitchBend?: { initialCents: number } };
export type BuiltinSynthSource = OscillatorNode & { _env: GainNode };

// Skip `onended` teardown on OfflineAudioContext: asynchronous main-thread
// callbacks fire at a varying render quantum while the offline render thread
// advances, mutating the live graph mid-render. Offline contexts and all their
// nodes are discarded after `startRendering()`.
function disconnectOnEnded(
    ctx: BaseAudioContext,
    source: AudioScheduledSourceNode,
    nodes: AudioNode[],
    onEnded?: () => void
): void {
    if (typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext) {
        return;
    }
    source.onended = () => {
        onEnded?.();
        for (const node of nodes) {
            try {
                node.disconnect();
            } catch (error) {
                logger.debug('[BuiltinSynthVoice] Ignored disconnect node error during teardown', error);
            }
        }
    };
}

export function completeBuiltinSynthVoice(
    input: Input,
    result: BuiltinSynthSource,
    cleanupNodes: AudioNode[],
    follower: ReturnType<typeof createBuiltinSynthVoiceFollower> | null
) {
    const { ctx, startTime, monitoredPitchBend } = input;
    const osc1 = result;
    if (!follower || !monitoredPitchBend) {
        disconnectOnEnded(ctx, osc1, cleanupNodes, () => follower?.end());
        if (!follower) {
            return result;
        }
        return { source: result, advance: follower.advance, retireAutomation: follower.retireAutomation };
    }

    const monitoredFollower = follower;
    let pitchOffset: ConstantSourceNode | null = null;
    let pitchControlRetired = false;
    let sourceEnded = false;
    const createPitchOffset = (cents: number, audioTime: number): ConstantSourceNode => {
        const offset = ctx.createConstantSource();
        offset.offset.setValueAtTime(cents, audioTime);
        offset.connect(osc1.detune);
        offset.start(audioTime);
        pitchOffset = offset;
        return offset;
    };
    if (monitoredPitchBend.initialCents !== 0) {
        createPitchOffset(monitoredPitchBend.initialCents, startTime);
    }
    const setPitchBend = (cents: number, audioTime: number): void => {
        if (pitchControlRetired || (!pitchOffset && cents === 0)) {
            return;
        }
        const offset = pitchOffset ?? createPitchOffset(0, audioTime);
        offset.offset.setTargetAtTime(cents, audioTime, 0.003);
    };
    const retireAutomation = (audioTime: number): boolean => {
        pitchControlRetired = true;
        return monitoredFollower.retireAutomation(audioTime);
    };
    disconnectOnEnded(ctx, osc1, cleanupNodes, () => {
        if (sourceEnded) {
            return;
        }
        sourceEnded = true;
        pitchControlRetired = true;
        monitoredFollower.end();
        if (pitchOffset) {
            pitchOffset.stop();
            pitchOffset.disconnect();
        }
    });
    return { source: result, advance: monitoredFollower.advance, retireAutomation, setPitchBend };
}
