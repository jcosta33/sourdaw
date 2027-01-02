import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { getAudioContext, getCurrentTime } from '#/modules/AudioEngine/useCases';

import { secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { type TempoChange, tempoMapStore } from '../../stores/tempoMapStore';
import { retireSupersededMidiMedia } from '../playheadScheduler/retireSupersededMidiMedia';

import { collectPreFaderSidechainSourceIds } from './hasActivePreFaderSidechainFeed';
import { rejoinEmissionFromBeat } from './rejoinEmissionFromBeat';
import { type PartProgramme, type ResolvedAudioPart } from './scheduledAudioPartIdentity';
import { scheduledAudioPartKeys } from './scheduledAudioPartKeys';
import { scheduleFrozenTrack } from './scheduleFrozenTrack';

const {
    compensationAt,
    cutSupersededParts,
    partKeyForPass,
    partProgramme,
    peekReenteredTrackIds,
    playableAudioBufferId,
    recordScheduledPartKey,
    retireSupersededKeys,
} = scheduledAudioPartKeys;

export type AudioEmissionTiming = {
    beatToAudioTime: (beat: number) => number;
    now: number | null;
};

export type PlannedAudioPartInfo = {
    part: ResolvedAudioPart;
    bufferId: string;
    clipKey: string;
};

export type AudioPartClaimInput = {
    info: PlannedAudioPartInfo;
    trackId: string;
    buffer: AudioBuffer;
    compensation: number;
    iteration: number;
    loopEnabled: boolean;
};

export type AudioPassClaim = {
    scheduledKey: string;
    programme: PartProgramme;
};

export type AudioPartScheduler = {
    partInfo(part: ResolvedAudioPart): PlannedAudioPartInfo | null;
    hasScheduledKey(key: string): boolean;
    claimPass(input: AudioPartClaimInput): AudioPassClaim | null;
    markPartScheduled(clipKey: string): void;
};

export type AudioTrackPlan = {
    trackId: string;
    parts: readonly ResolvedAudioPart[];
    candidates: readonly ResolvedAudioPart[];
    compensation: number;
    loopGateFromBeat: number;
    fromBeat: number;
    toBeat: number;
    floorsToWindowStart: boolean;
    initialSchedulingAnchor: number | undefined;
    windowTiming: AudioEmissionTiming;
};

export type PlanAudioWindowInput = {
    fromBeat: number;
    toBeat: number;
    accumulatedPosition: number;
    scheduledAudioClipsSet: Set<string>;
    scheduledFrozenTracks: Set<string>;
    activeAudioSources: AudioBufferSourceNode[];
    transport: TransportState;
    initialSchedulingAnchor: number | undefined;
    options: { mediaOwnerTransition?: boolean; onlyTrackId?: string; rollingSchedulingAnchor?: number };
    floorsToWindowStart: boolean;
};

export type AudioWindowPlan = AudioPartScheduler & {
    ctx: BaseAudioContext;
    changes: readonly TempoChange[];
    audioTracks: readonly AudioTrackPlan[];
    unfrozenTracks: readonly Track[];
    reenteredTrackIds: ReadonlySet<string>;
};

type AudioTrackSelection = {
    track: Track;
    parts: ResolvedAudioPart[];
};

type PlanAudioWindowState = {
    fromBeat: number;
    toBeat: number;
    accumulatedPosition: number;
    scheduledAudioClipsSet: Set<string>;
    scheduledFrozenTracks: Set<string>;
    activeAudioSources: AudioBufferSourceNode[];
    transport: TransportState;
    initialSchedulingAnchor: number | undefined;
    mediaOwnerTransition: boolean | undefined;
    onlyTrackId: string | undefined;
    rollingSchedulingAnchor: number | undefined;
    floorsToWindowStart: boolean;
    tracks: readonly Track[];
    ctx: BaseAudioContext;
    changes: readonly TempoChange[];
    busTrackIds: ReadonlySet<string>;
    preFaderSidechainSourceIds: ReadonlySet<string>;
    unfrozenTracks: Track[];
    audioTracks: AudioTrackSelection[];
    compensationByTrack: Map<string, number>;
    partKeysByPart: WeakMap<ResolvedAudioPart, string>;
    partInfosByPart: WeakMap<ResolvedAudioPart, PlannedAudioPartInfo>;
};

type RejoinsTrackAtPlayheadInput = {
    rejoinsAtPlayhead: boolean;
    reenteredTrackIds: ReadonlySet<string>;
    trackId: string;
    floorsToWindowStart: boolean;
};

function collectEnabledBusIds(tracks: readonly Track[]): ReadonlySet<string> {
    return new Set(
        tracks.filter((candidate) => candidate.kind === 'bus' && !candidate.disabled).map((candidate) => candidate.id)
    );
}

// #3651 — the live twin of the offline mixdown's FX-8 cue-send rule. A muted
// track is still scheduled when a pre-fader send or pre-fader sidechain route
// can feed a live destination; the strip's own mute keeps the direct path silent.
function canScheduleTrackAudio(
    track: Track,
    busTrackIds: ReadonlySet<string>,
    preFaderSidechainSourceIds: ReadonlySet<string>
): boolean {
    if (track.disabled) {
        return false;
    }
    return (
        !track.muted ||
        track.sends.some((send) => send.preFader && busTrackIds.has(send.busId)) ||
        preFaderSidechainSourceIds.has(track.id)
    );
}

function isWindowTrack(track: Track, onlyTrackId: string | undefined): boolean {
    if (track.kind !== 'audio' && track.kind !== 'midi') {
        return false;
    }
    if (onlyTrackId !== undefined && track.id !== onlyTrackId) {
        return false;
    }
    return true;
}

function frozenBufferIdOf(track: Track): string | null {
    if (track.freezeState.status !== 'frozen') {
        return null;
    }
    if (!track.freezeState.frozenBufferId) {
        return null;
    }
    return track.freezeState.frozenBufferId;
}

function admitFrozenTrack(state: PlanAudioWindowState, track: Track, frozenBufferId: string): boolean {
    const frozenKey = `${track.id}:${frozenBufferId}`;
    const maySound = canScheduleTrackAudio(track, state.busTrackIds, state.preFaderSidechainSourceIds);
    if (track.kind === 'audio' && maySound && !state.scheduledFrozenTracks.has(frozenKey)) {
        let windowStartBeat: number | null = null;
        if (state.floorsToWindowStart) {
            windowStartBeat = state.fromBeat;
        }
        const scheduled = scheduleFrozenTrack(
            track,
            state.accumulatedPosition,
            state.activeAudioSources,
            state.transport.tempo,
            windowStartBeat,
            state.initialSchedulingAnchor
        );
        if (scheduled) {
            state.scheduledFrozenTracks.add(frozenKey);
        }
    }
    return retireSupersededMidiMedia(
        [track],
        state.ctx,
        state.scheduledAudioClipsSet,
        state.scheduledFrozenTracks,
        state.activeAudioSources
    );
}

function admitAudioTracks(state: PlanAudioWindowState): boolean {
    let cutAny = false;
    for (const track of state.tracks) {
        if (!isWindowTrack(track, state.onlyTrackId)) {
            continue;
        }
        const frozenBufferId = frozenBufferIdOf(track);
        if (frozenBufferId !== null) {
            if (admitFrozenTrack(state, track, frozenBufferId)) {
                cutAny = true;
            }
            continue;
        }
        state.unfrozenTracks.push(track);
        if (!canScheduleTrackAudio(track, state.busTrackIds, state.preFaderSidechainSourceIds)) {
            continue;
        }
        const parts = resolveClipsWithComping(track.id, track.clips);
        const cut = cutSupersededParts({
            trackId: track.id,
            parts,
            scheduledAudioClipsSet: state.scheduledAudioClipsSet,
            activeAudioSources: state.activeAudioSources,
            ctx: state.ctx,
        });
        if (cut) {
            cutAny = true;
        }
        state.audioTracks.push({ track, parts });
    }
    return cutAny;
}

function shouldRejoinAtPlayhead(state: PlanAudioWindowState, cutAny: boolean): boolean {
    const supersededOwnerPresent = retireSupersededMidiMedia(
        state.unfrozenTracks,
        state.ctx,
        state.scheduledAudioClipsSet,
        state.scheduledFrozenTracks,
        state.activeAudioSources,
        'detect'
    );
    const retired = retireSupersededKeys({
        audioTracks: state.audioTracks,
        scheduledAudioClipsSet: state.scheduledAudioClipsSet,
        retireAbsentTracks: state.onlyTrackId === undefined,
        compensationByTrack: state.compensationByTrack,
        activeAudioSources: state.activeAudioSources,
        ctx: state.ctx,
        accumulatedPosition: state.accumulatedPosition,
        fromBeat: state.fromBeat,
        toBeat: state.toBeat,
    });
    if (state.floorsToWindowStart || state.accumulatedPosition >= state.fromBeat) {
        return false;
    }
    return (
        cutAny ||
        retired.cutAny ||
        retired.supersededPlayable ||
        state.mediaOwnerTransition === true ||
        supersededOwnerPresent
    );
}

function rejoinsTrackAtPlayhead(input: RejoinsTrackAtPlayheadInput): boolean {
    if (input.floorsToWindowStart) {
        return false;
    }
    return input.rejoinsAtPlayhead || input.reenteredTrackIds.has(input.trackId);
}

function createAudioTrackClock(state: PlanAudioWindowState, compensation: number): (beat: number) => number {
    function beatToAudioTime(beat: number): number {
        return (
            (state.initialSchedulingAnchor ?? state.rollingSchedulingAnchor ?? getCurrentTime()) +
            secondsBetweenBeats(state.changes, state.accumulatedPosition, beat, state.transport.tempo) +
            compensation
        );
    }
    return beatToAudioTime;
}

function selectAudioTrackCandidates(
    parts: readonly ResolvedAudioPart[],
    fromBeat: number,
    toBeat: number
): ResolvedAudioPart[] {
    const candidates: ResolvedAudioPart[] = [];
    for (const part of parts) {
        if (part.startBeat > toBeat || part.endBeat < fromBeat) {
            continue;
        }
        if (playableAudioBufferId(part) === null) {
            continue;
        }
        candidates.push(part);
    }
    return candidates;
}

function planAudioTrack(
    state: PlanAudioWindowState,
    audioTrack: AudioTrackSelection,
    rejoinsAtPlayhead: boolean,
    reenteredTrackIds: ReadonlySet<string>
): AudioTrackPlan {
    const rejoinsThisTrack = rejoinsTrackAtPlayhead({
        rejoinsAtPlayhead,
        reenteredTrackIds,
        trackId: audioTrack.track.id,
        floorsToWindowStart: state.floorsToWindowStart,
    });
    const compensation = compensationAt(state.compensationByTrack, audioTrack.track.id);
    const beatToAudioTime = createAudioTrackClock(state, compensation);
    const windowTiming: AudioEmissionTiming = { beatToAudioTime, now: null };
    const emissionFromBeat = rejoinEmissionFromBeat({
        rejoinsAtPlayhead: rejoinsThisTrack,
        transport: state.transport,
        changes: state.changes,
        accumulatedPosition: state.accumulatedPosition,
        fromBeat: state.fromBeat,
        compensation,
        beatToAudioTime,
    });
    let loopGateFromBeat = state.fromBeat;
    if (rejoinsThisTrack) {
        loopGateFromBeat = state.accumulatedPosition;
    }
    const candidates = selectAudioTrackCandidates(audioTrack.parts, emissionFromBeat, state.toBeat);
    return {
        trackId: audioTrack.track.id,
        parts: audioTrack.parts,
        candidates,
        compensation,
        loopGateFromBeat,
        fromBeat: emissionFromBeat,
        toBeat: state.toBeat,
        floorsToWindowStart: state.floorsToWindowStart,
        initialSchedulingAnchor: state.initialSchedulingAnchor,
        windowTiming,
    };
}

function createPlanState(input: PlanAudioWindowInput, tracks: readonly Track[]): PlanAudioWindowState {
    const changes = tempoMapStore.value?.changes ?? [];
    const ctx = getAudioContext();
    return {
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        accumulatedPosition: input.accumulatedPosition,
        scheduledAudioClipsSet: input.scheduledAudioClipsSet,
        scheduledFrozenTracks: input.scheduledFrozenTracks,
        activeAudioSources: input.activeAudioSources,
        transport: input.transport,
        initialSchedulingAnchor: input.initialSchedulingAnchor,
        mediaOwnerTransition: input.options.mediaOwnerTransition,
        onlyTrackId: input.options.onlyTrackId,
        rollingSchedulingAnchor: input.options.rollingSchedulingAnchor,
        floorsToWindowStart: input.floorsToWindowStart,
        tracks,
        ctx,
        changes,
        busTrackIds: collectEnabledBusIds(tracks),
        preFaderSidechainSourceIds: collectPreFaderSidechainSourceIds(tracks),
        unfrozenTracks: [],
        audioTracks: [],
        compensationByTrack: new Map(),
        partKeysByPart: new WeakMap(),
        partInfosByPart: new WeakMap(),
    };
}

function readPlannedAudioPart(state: PlanAudioWindowState, part: ResolvedAudioPart): PlannedAudioPartInfo | null {
    const cached = state.partInfosByPart.get(part);
    if (cached) {
        return cached;
    }
    const bufferId = playableAudioBufferId(part);
    if (bufferId === null) {
        return null;
    }
    const info = {
        part,
        bufferId,
        clipKey: partKeyForPass(part, bufferId, state.partKeysByPart),
    };
    state.partInfosByPart.set(part, info);
    return info;
}

function claimAudioPass(state: PlanAudioWindowState, input: AudioPartClaimInput): AudioPassClaim | null {
    const { info, trackId, buffer, compensation, iteration, loopEnabled } = input;
    let scheduledKey = info.clipKey;
    if (loopEnabled) {
        scheduledKey = `${info.clipKey}:${String(iteration)}`;
    }
    if (state.scheduledAudioClipsSet.has(scheduledKey)) {
        return null;
    }
    state.scheduledAudioClipsSet.add(scheduledKey);
    const part = info.part;
    const programme = partProgramme(part);
    recordScheduledPartKey(state.scheduledAudioClipsSet, scheduledKey, {
        trackId,
        clipId: part.id,
        partKey: info.clipKey,
        bufferId: info.bufferId,
        buffer,
        compensation,
        startBeat: part.startBeat,
        endBeat: part.endBeat,
        regionStartBeat: part.regionStartBeat,
        regionEndBeat: part.regionEndBeat,
        programme,
    });
    return { scheduledKey, programme };
}

export function planAudioWindow(input: PlanAudioWindowInput): AudioWindowPlan | null {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return null;
    }
    const state = createPlanState(input, tracks);
    const cutAny = admitAudioTracks(state);
    const rejoinsAtPlayhead = shouldRejoinAtPlayhead(state, cutAny);
    const reenteredTrackIds = peekReenteredTrackIds(state.scheduledAudioClipsSet, state.audioTracks);
    const audioTracks: AudioTrackPlan[] = [];
    for (const audioTrack of state.audioTracks) {
        audioTracks.push(planAudioTrack(state, audioTrack, rejoinsAtPlayhead, reenteredTrackIds));
    }

    function partInfo(part: ResolvedAudioPart): PlannedAudioPartInfo | null {
        return readPlannedAudioPart(state, part);
    }

    function hasScheduledKey(key: string): boolean {
        return state.scheduledAudioClipsSet.has(key);
    }

    function claimPass(claim: AudioPartClaimInput): AudioPassClaim | null {
        return claimAudioPass(state, claim);
    }

    function markPartScheduled(clipKey: string): void {
        state.scheduledAudioClipsSet.add(clipKey);
    }

    return {
        ctx: state.ctx,
        changes: state.changes,
        audioTracks,
        unfrozenTracks: state.unfrozenTracks,
        reenteredTrackIds,
        partInfo,
        hasScheduledKey,
        claimPass,
        markPartScheduled,
    };
}
