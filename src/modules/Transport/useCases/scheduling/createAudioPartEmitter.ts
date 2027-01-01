import { getGainEnvelopeSeries } from '#/modules/Arrangement/stores';
import { createBufferSource, ensureTrackStrip, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { projectAudioPlaybackPassSegments } from '#/utils/audioSourceTime';
import { hasPartialFadeEndpoints } from '#/utils/clipFadeEnvelope';
import {
    applyGainCurveAnchorsToParam,
    envelopeGainDbToLinear,
    foldGainCurveAnchorsToAudibleStart,
} from '#/utils/clipGainEnvelopeSchedule';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { projectLoopedClipFadeEnvelope } from '#/utils/projectLoopedClipFadeEnvelope';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { type SourceWithFade } from '../../models/SourceWithFade';
import { getTempoAtBeat, secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { type TempoChange } from '../../stores/tempoMapStore';

import { gainNodePool } from './audioClipSchedulingState';
import {
    type AudioEmissionTiming,
    type AudioPartScheduler,
    type AudioPassClaim,
    type AudioTrackPlan,
    type PlannedAudioPartInfo,
} from './planAudioWindow';
import { type AudioSegmentPlan, prepareAudioPassSegments } from './prepareAudioPassSegments';
import { projectAudioClipFadeSchedule } from './projectAudioClipFadeSchedule';
import { resolveScheduledMicroFades } from './resolveScheduledMicroFades';
import { type ScheduledPartSource, type ScheduledPartTag } from './scheduledAudioPartKeys';

type AudioPassSchedule = {
    plans: AudioSegmentPlan[];
    fadeSchedule: ReturnType<typeof projectAudioClipFadeSchedule>;
};

type AudioPassContext = {
    state: CreateAudioPartEmitterInput;
    trackPlan: AudioTrackPlan;
    info: PlannedAudioPartInfo;
    buffer: AudioBuffer;
    timing: AudioEmissionTiming;
    playback: NonNullable<ReturnType<typeof createPartPlayback>>;
    iterStartBeat: number;
    iterDurationBeats: number;
    isFirstIter: boolean;
    isLastIter: boolean;
    needsMicroFadeIn: boolean;
    needsMicroFadeOut: boolean;
    fadeGain: GainNode;
    envGainNode: GainNode | null;
    envelopeSeries: ReturnType<typeof getGainEnvelopeSeries>;
    outputNode: AudioNode;
    partTag: ScheduledPartTag;
};

type EmitAudioPartInput = {
    state: CreateAudioPartEmitterInput;
    trackPlan: AudioTrackPlan;
    info: PlannedAudioPartInfo;
    buffer: AudioBuffer;
    timing: AudioEmissionTiming;
    passes: 'window' | 'continuation';
};

type EmitAudioPassInput = {
    state: CreateAudioPartEmitterInput;
    trackPlan: AudioTrackPlan;
    info: PlannedAudioPartInfo;
    buffer: AudioBuffer;
    timing: AudioEmissionTiming;
    playback: NonNullable<ReturnType<typeof createPartPlayback>>;
    iteration: number;
    stripHolder: { strip: ReturnType<typeof ensureTrackStrip> | undefined };
};

export type AudioBufferLookup = {
    getWindowBuffer(info: PlannedAudioPartInfo): AudioBuffer | null;
    handleMissingWindowBuffer(info: PlannedAudioPartInfo): boolean;
    getContinuationBuffer(info: PlannedAudioPartInfo): AudioBuffer | null;
};

export type CreateAudioPartEmitterInput = {
    ctx: BaseAudioContext;
    changes: readonly TempoChange[];
    transport: TransportState;
    activeAudioSources: AudioBufferSourceNode[];
    scheduler: AudioPartScheduler;
    buffers: AudioBufferLookup;
};

export type AudioPartEmitter = {
    reachesTransportLoopEnd(trackPlan: AudioTrackPlan, beat: number): boolean;
    emitTrack(trackPlan: AudioTrackPlan): void;
};

function acquireGainNode(ctx: BaseAudioContext): GainNode {
    const node = gainNodePool.pop();
    if (node) {
        node.gain.cancelScheduledValues(ctx.currentTime);
        node.gain.setValueAtTime(1, ctx.currentTime);
        return node;
    }
    return ctx.createGain();
}

function disconnectGainNode(node: GainNode, ctx: BaseAudioContext): boolean {
    try {
        node.disconnect();
        node.gain.cancelScheduledValues(ctx.currentTime);
        return true;
    } catch {
        return false;
    }
}

function releasePassGains(context: AudioPassContext): void {
    if (disconnectGainNode(context.fadeGain, context.state.ctx)) {
        gainNodePool.push(context.fadeGain);
    }
    if (context.envGainNode) {
        if (disconnectGainNode(context.envGainNode, context.state.ctx)) {
            gainNodePool.push(context.envGainNode);
        }
    }
}

function reachesLoopEndAtTrack(state: CreateAudioPartEmitterInput, trackPlan: AudioTrackPlan, beat: number): boolean {
    const { transport } = state;
    return transport.isLooping === true && trackPlan.loopGateFromBeat < transport.loopEnd && beat >= transport.loopEnd;
}

function createPartPlayback(input: {
    state: CreateAudioPartEmitterInput;
    trackPlan: AudioTrackPlan;
    info: PlannedAudioPartInfo;
    passes: 'window' | 'continuation';
}) {
    const { state, trackPlan, info, passes } = input;
    const part = info.part;
    let stretchRatio = 1;
    if (part.stretchMode !== undefined && part.stretchMode !== 'off') {
        stretchRatio = boundStretchRatio(part.stretchRatio ?? 1);
    }
    const clipTempo = getTempoAtBeat(state.changes, part.startBeat, state.transport.tempo);
    const clipVisualLength = part.endBeat - part.startBeat;
    const loopProjection = projectClipLoopExpansion({
        clipDurationBeats: clipVisualLength,
        configuredLoopLengthBeats: part.loopLength,
        loopEnabled: part.loopEnabled ?? false,
    });
    const loopLen = loopProjection.loopLengthBeats;
    const maxIterations = loopProjection.iterationCount;
    const loopEnabled = part.loopEnabled ?? false;
    const isSinglePass = maxIterations === 1;
    if (passes === 'continuation' && !isSinglePass) {
        return null;
    }
    let startIteration = 0;
    let endIteration = Math.min(1, maxIterations);
    if (loopEnabled && passes === 'window') {
        startIteration = Math.max(0, Math.floor((trackPlan.fromBeat - part.startBeat) / loopLen));
        endIteration = Math.min(maxIterations, Math.ceil((trackPlan.toBeat - part.startBeat) / loopLen));
        startIteration = Math.min(startIteration, endIteration);
    }
    return {
        stretchRatio,
        clipGain: part.gain,
        clipTempo,
        loopProjection,
        loopLen,
        maxIterations,
        loopEnabled,
        isSinglePass,
        startIteration,
        endIteration,
    };
}

function openAudioPass(input: EmitAudioPassInput & { claim: AudioPassClaim }): AudioPassContext {
    const { state, trackPlan, info, buffer, timing, playback, iteration, stripHolder, claim } = input;
    let strip = stripHolder.strip;
    if (!strip) {
        strip = ensureTrackStrip(trackPlan.trackId);
        stripHolder.strip = strip;
    }
    const iterOffsetBeats = iteration * playback.loopLen;
    const iterStartBeat = info.part.startBeat + iterOffsetBeats;
    const remainingBeats = info.part.endBeat - iterStartBeat;
    const iterDurationBeats = Math.min(playback.loopLen, remainingBeats);
    const isFirstIter = iteration === 0;
    const isLastIter = iteration === playback.maxIterations - 1;
    const needsMicroFadeIn = isFirstIter && info.part.fadeInBeats === 0;
    const needsMicroFadeOut = isLastIter && info.part.fadeOutBeats === 0;
    let outputNode: AudioNode = strip.gainNode;
    const fadeGain = acquireGainNode(state.ctx);
    const envelopeSeries = getGainEnvelopeSeries(info.part.id, iterOffsetBeats, iterOffsetBeats + iterDurationBeats);
    let envGainNode: GainNode | null = null;
    if (envelopeSeries) {
        envGainNode = acquireGainNode(state.ctx);
    }
    fadeGain.connect(outputNode);
    outputNode = fadeGain;
    if (envGainNode) {
        envGainNode.connect(outputNode);
        outputNode = envGainNode;
    }
    const partTag: ScheduledPartTag = {
        trackId: trackPlan.trackId,
        clipId: info.part.id,
        partKey: info.clipKey,
        scheduledKey: claim.scheduledKey,
        programme: claim.programme,
    };
    return {
        state,
        trackPlan,
        info,
        buffer,
        timing,
        playback,
        iterStartBeat,
        iterDurationBeats,
        isFirstIter,
        isLastIter,
        needsMicroFadeIn,
        needsMicroFadeOut,
        fadeGain,
        envGainNode,
        envelopeSeries,
        outputNode,
        partTag,
    };
}

function prepareAudioPassPlans(context: AudioPassContext): {
    plans: AudioSegmentPlan[];
    iterStartTime: number;
    now: number;
} {
    const { state, trackPlan, info, buffer, timing, playback, iterStartBeat, iterDurationBeats } = context;
    const part = info.part;
    const passSegments = projectAudioPlaybackPassSegments({
        clip: part,
        loopLengthBeats: playback.loopLen,
        iterationStartBeat: iterStartBeat,
        iterationEndBeat: iterStartBeat + iterDurationBeats,
        stretchRatio: playback.stretchRatio,
        tempoAtClipStart: playback.clipTempo,
        secondsAtBeat: (beat) => secondsBetweenBeats(state.changes, 0, beat, state.transport.tempo),
        isFirstIteration: context.isFirstIter,
        fadeInBeats: part.fadeInBeats,
    });
    const iterStartTime = timing.beatToAudioTime(iterStartBeat);
    const now = timing.now ?? getCurrentTime();
    try {
        const plans = prepareAudioPassSegments({
            passSegments,
            changes: state.changes,
            transport: state.transport,
            fromBeat: trackPlan.fromBeat,
            floorsToWindowStart: trackPlan.floorsToWindowStart,
            initialSchedulingAnchor: trackPlan.initialSchedulingAnchor,
            compensation: trackPlan.compensation,
            iterStartBeat,
            iterStartTime,
            now,
            stretchRatio: playback.stretchRatio,
            buffer,
            beatToAudioTime: timing.beatToAudioTime,
        });
        return { plans, iterStartTime, now };
    } catch (error) {
        releasePassGains(context);
        throw error;
    }
}

function prepareAudioPassSchedule(
    context: AudioPassContext,
    passPlans: ReturnType<typeof prepareAudioPassPlans>
): AudioPassSchedule | null {
    const { plans, iterStartTime, now } = passPlans;
    if (plans.length === 0) {
        return null;
    }
    try {
        const firstPlan = plans[0];
        const lastPlan = plans[plans.length - 1];
        if (firstPlan === undefined || lastPlan === undefined) {
            throw new Error('Audio pass is missing its first or last segment plan');
        }
        const { state, info, timing, playback, iterStartBeat } = context;
        const part = info.part;
        let fadeInEndTime: number | null = null;
        let fadeIn: { startGain?: number; endGain?: number } | undefined;
        if (context.isFirstIter && part.fadeInBeats > 0) {
            fadeInEndTime =
                iterStartTime +
                secondsBetweenBeats(
                    state.changes,
                    iterStartBeat,
                    iterStartBeat + part.fadeInBeats,
                    state.transport.tempo
                );
            fadeIn = { startGain: part.fadeInStartGain, endGain: part.fadeInEndGain };
        }
        let fadeOut: { endTime: number; duration: number; startGain?: number; endGain?: number } | null = null;
        if (context.isLastIter && part.fadeOutBeats > 0) {
            fadeOut = {
                endTime: timing.beatToAudioTime(part.endBeat),
                duration: secondsBetweenBeats(
                    state.changes,
                    part.endBeat - part.fadeOutBeats,
                    part.endBeat,
                    state.transport.tempo
                ),
                startGain: part.fadeOutStartGain,
                endGain: part.fadeOutEndGain,
            };
        }
        const crossingFades = projectLoopedClipFadeEnvelope({
            clip: part,
            loop: playback.loopProjection,
            beatToSeconds: (beat) =>
                iterStartTime + secondsBetweenBeats(state.changes, iterStartBeat, beat, state.transport.tempo),
        });
        const microFades = resolveScheduledMicroFades({
            clip: part,
            firstPlan,
            now,
            isSinglePass: playback.isSinglePass,
            needsMicroFadeIn: context.needsMicroFadeIn,
            needsMicroFadeOut: context.needsMicroFadeOut,
        });
        const fadeSchedule = projectAudioClipFadeSchedule({
            first: firstPlan,
            last: lastPlan,
            now,
            clipGain: playback.clipGain,
            fadeInEndTime,
            fadeIn,
            fadeOut,
            crossingFades,
            crossingHasPartialFade: hasPartialFadeEndpoints(part),
            isLastIteration: context.isLastIter,
            ...microFades,
        });
        context.fadeGain.gain.cancelScheduledValues(0);
        context.fadeGain.gain.value = fadeSchedule.initialGain;
        return { plans, fadeSchedule };
    } catch (error) {
        releasePassGains(context);
        throw error;
    }
}

function startAudioSources(context: AudioPassContext, schedule: AudioPassSchedule): void {
    const { state, trackPlan, info, buffer, playback, fadeGain, outputNode, partTag } = context;
    const startedSources: AudioBufferSourceNode[] = [];
    for (const plan of schedule.plans) {
        let source: AudioBufferSourceNode | undefined;
        try {
            source = createBufferSource();
            source.buffer = buffer;
            if (playback.stretchRatio !== 1) {
                source.playbackRate.value = playback.stretchRatio;
            }
            // The source's compensated tail belongs to this same pass.
            (source as SourceWithFade).compensationSeconds = trackPlan.compensation;
            (source as SourceWithFade).fadeGainNode = fadeGain;
            (source as ScheduledPartSource).scheduledPart = partTag;
            (source as SourceWithFade).scheduledTrackId = trackPlan.trackId;
            (source as SourceWithFade).scheduledBufferId = info.part.audioBufferId;
            (source as SourceWithFade).scheduledAudioKey = partTag.scheduledKey;
            source.connect(outputNode);
            source.start(plan.startTime, plan.bufferOffset, plan.bufferDuration);
        } catch (error) {
            source?.disconnect();
            if (startedSources.length === 0) {
                releasePassGains(context);
            }
            throw error;
        }
        const startedSource = source;
        Object.assign(startedSource, {
            scheduledStartTime: plan.startTime,
            scheduledBufferOffset: plan.bufferOffset,
            scheduledPlaybackRate: startedSource.playbackRate.value,
            scheduledEndTime: plan.startTime + plan.bufferDuration / startedSource.playbackRate.value,
        });

        startedSources.push(startedSource);
        // Publish each successful start before another segment or gain write can
        // throw, so its pass owner can retire partial work.
        state.activeAudioSources.push(startedSource);
        startedSource.onended = () => {
            const activeIndex = state.activeAudioSources.indexOf(startedSource);
            if (activeIndex >= 0) {
                state.activeAudioSources.splice(activeIndex, 1);
            }
            const startedIndex = startedSources.indexOf(startedSource);
            if (startedIndex >= 0) {
                startedSources.splice(startedIndex, 1);
            }
            if (startedSources.length === 0) {
                releasePassGains(context);
            }
        };
    }
}

function applyAudioPassAutomation(
    context: AudioPassContext,
    passPlans: ReturnType<typeof prepareAudioPassPlans>,
    schedule: AudioPassSchedule
): void {
    // One ordered programme drives both initialization and automation. Keep
    // writes after starts so each partial source is already owned if a write fails.
    for (const event of schedule.fadeSchedule.events) {
        if (event.kind === 'set') {
            context.fadeGain.gain.setValueAtTime(event.gain, event.time);
        } else {
            context.fadeGain.gain.linearRampToValueAtTime(event.gain, event.time);
        }
    }
    const firstPlan = schedule.plans[0];
    if (!firstPlan) {
        return;
    }
    if (!context.envGainNode || !context.envelopeSeries) {
        return;
    }
    // #2865 — the envelope's breakpoints, mapped through the same beat→time law
    // every fade above uses and held to where sound actually begins.
    const anchors = foldGainCurveAnchorsToAudibleStart(
        context.envelopeSeries.map((point) => ({
            time: context.timing.beatToAudioTime(context.info.part.startBeat + point.beatOffset),
            gain: envelopeGainDbToLinear(point.gainDb),
        })),
        Math.max(firstPlan.audibleStartTime, passPlans.now)
    );
    applyGainCurveAnchorsToParam(context.envGainNode.gain, anchors);
}

function emitAudioPass(input: EmitAudioPassInput): AudioEmissionTiming | null {
    const { state, trackPlan, info, buffer, timing, playback, iteration } = input;
    const claim = state.scheduler.claimPass({
        info,
        trackId: trackPlan.trackId,
        buffer,
        compensation: trackPlan.compensation,
        iteration,
        loopEnabled: playback.loopEnabled,
    });
    if (!claim) {
        if (!playback.isSinglePass) {
            return null;
        }
        return timing;
    }
    const context = openAudioPass({ ...input, claim });
    const passPlans = prepareAudioPassPlans(context);
    let continuation: AudioEmissionTiming | null = null;
    if (playback.isSinglePass) {
        const changes = context.state.changes;
        const tempo = context.state.transport.tempo;
        const iterStartBeat = context.iterStartBeat;
        continuation = {
            beatToAudioTime: (beat) =>
                passPlans.iterStartTime + secondsBetweenBeats(changes, iterStartBeat, beat, tempo),
            now: passPlans.now,
        };
    }
    const schedule = prepareAudioPassSchedule(context, passPlans);
    if (!schedule) {
        releasePassGains(context);
        return continuation;
    }
    startAudioSources(context, schedule);
    applyAudioPassAutomation(context, passPlans, schedule);
    return continuation;
}

function emitAudioPart(input: EmitAudioPartInput): AudioEmissionTiming | null {
    const { state, trackPlan, info, buffer, timing, passes } = input;
    const playback = createPartPlayback({ state, trackPlan, info, passes });
    if (!playback) {
        return null;
    }
    const stripHolder: { strip: ReturnType<typeof ensureTrackStrip> | undefined } = { strip: undefined };
    let continuation: AudioEmissionTiming | null = null;
    for (let iteration = playback.startIteration; iteration < playback.endIteration; iteration += 1) {
        const passTiming = emitAudioPass({
            state,
            trackPlan,
            info,
            buffer,
            timing,
            playback,
            iteration,
            stripHolder,
        });
        if (passTiming) {
            continuation = passTiming;
        }
    }
    return continuation;
}

function emitContinuingParts(
    state: CreateAudioPartEmitterInput,
    trackPlan: AudioTrackPlan,
    previousInfo: PlannedAudioPartInfo,
    firstTiming: AudioEmissionTiming
): void {
    let previous = previousInfo.part;
    let timing: AudioEmissionTiming | null = firstTiming;
    while (timing !== null && !reachesLoopEndAtTrack(state, trackPlan, previous.endBeat)) {
        const boundaryBeat = previous.endBeat;
        const next = trackPlan.parts.find((part) => part.id === previous.id && part.startBeat === boundaryBeat);
        if (!next) {
            return;
        }
        const nextInfo = state.scheduler.partInfo(next);
        if (!nextInfo) {
            return;
        }
        const buffer = state.buffers.getContinuationBuffer(nextInfo);
        if (!buffer) {
            return;
        }
        timing = emitAudioPart({
            state,
            trackPlan,
            info: nextInfo,
            buffer,
            timing,
            passes: 'continuation',
        });
        previous = next;
    }
}

function emitAudioTrack(state: CreateAudioPartEmitterInput, trackPlan: AudioTrackPlan): void {
    for (const part of trackPlan.candidates) {
        if (reachesLoopEndAtTrack(state, trackPlan, part.startBeat)) {
            continue;
        }
        const info = state.scheduler.partInfo(part);
        if (!info) {
            continue;
        }
        if (state.scheduler.hasScheduledKey(info.clipKey)) {
            // Emitted by an earlier pass: what continues it may have been
            // replaced since by an edit this pass's reconciliation cut.
            emitContinuingParts(state, trackPlan, info, trackPlan.windowTiming);
            continue;
        }
        const buffer = state.buffers.getWindowBuffer(info);
        if (!buffer) {
            if (state.buffers.handleMissingWindowBuffer(info)) {
                state.scheduler.markPartScheduled(info.clipKey);
            }
            continue;
        }
        const continuation = emitAudioPart({
            state,
            trackPlan,
            info,
            buffer,
            timing: trackPlan.windowTiming,
            passes: 'window',
        });
        if (continuation) {
            emitContinuingParts(state, trackPlan, info, continuation);
        }
    }
}

export function createAudioPartEmitter(input: CreateAudioPartEmitterInput): AudioPartEmitter {
    const state = input;

    function reachesTransportLoopEnd(trackPlan: AudioTrackPlan, beat: number): boolean {
        return reachesLoopEndAtTrack(state, trackPlan, beat);
    }

    function emitTrack(trackPlan: AudioTrackPlan): void {
        emitAudioTrack(state, trackPlan);
    }

    return { reachesTransportLoopEnd, emitTrack };
}
