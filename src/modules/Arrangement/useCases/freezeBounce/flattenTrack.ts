import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { getFrozenTrackPrintedLatency } from '#/modules/AudioEngine/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { resolveFrozenBufferTail } from '#/utils/frozenBufferTail';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip, type Track } from '../../models/Track';
import { updateTrack } from '../../repositories/track/updateTrack';
import { isSilentAudioBuffer } from '../../services/isSilentAudioBuffer';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { trackStore } from '../../stores/trackStore';
import { resolveClipsWithComping } from '../resolveComping';

import { captureFlattenMidiRouteClearing } from './captureFlattenMidiRouteClearing';
import { hasRightEdgeMicroFadeOrSilence } from './hasRightEdgeMicroFadeOrSilence';

function shouldSkipFlattenMicroFadeOut(
    track: Track,
    endBeat: number,
    frozenTailSeconds: number,
    frozenBuffer: AudioBuffer | undefined
): boolean {
    if (frozenBuffer === undefined) {
        return false;
    }
    const edgeCheckClips = resolveClipsWithComping(track.id, track.clips);
    const hasAudioClipEndingAtEnd =
        frozenTailSeconds === 0 &&
        edgeCheckClips.some(
            (clip) =>
                clip.type === 'audio' &&
                !clip.muted &&
                Math.abs(clip.endBeat - endBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE
        );
    return hasRightEdgeMicroFadeOrSilence(frozenBuffer, hasAudioClipEndingAtEnd);
}

function buildFlattenedClip(input: {
    trackId: string;
    trackName: string;
    color: string;
    startBeat: number;
    endBeat: number;
    frozenBufferId: string;
    frozenTailSeconds: number;
    printedLatencySeconds: number;
    skipMicroFadeOut: boolean;
}): Clip {
    const clip: Clip = {
        id: `flattened-${crypto.randomUUID()}`,
        trackId: input.trackId,
        name: `${input.trackName} (Flattened)`,
        startBeat: input.startBeat,
        endBeat: input.endBeat + input.frozenTailSeconds * ((transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM) / 60),
        type: 'audio',
        audioBufferId: input.frozenBufferId,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1.0,
        color: input.color,
        locked: false,
        muted: false,
        skipMicroFadeIn: true,
    };
    if (input.printedLatencySeconds > 0) {
        clip.audioOffsetSeconds = input.printedLatencySeconds;
    }
    if (input.skipMicroFadeOut) {
        clip.skipMicroFadeOut = true;
    }
    return clip;
}

function resolvePrintedLatencySeconds(track: Track, frozenBuffer: AudioBuffer | undefined): number {
    const recordedPrintedLatency = track.freezeState.renderSettings?.printedLatencySeconds;
    if (
        typeof recordedPrintedLatency === 'number' &&
        Number.isFinite(recordedPrintedLatency) &&
        recordedPrintedLatency >= 0
    ) {
        return recordedPrintedLatency;
    }
    const shift = getFrozenTrackPrintedLatency(track.id);
    const sampleRate = track.freezeState.renderSettings?.sampleRate ?? frozenBuffer?.sampleRate;
    if (typeof sampleRate === 'number' && Number.isFinite(sampleRate) && sampleRate > 0) {
        return Math.round(shift * sampleRate) / sampleRate;
    }
    return shift;
}

function resolveEffectiveTailSeconds(track: Track, printedLatencySeconds: number): number {
    const bakedTail = resolveFrozenBufferTail(track.freezeState.renderSettings);
    if (bakedTail.known) {
        return Math.max(0, bakedTail.seconds - printedLatencySeconds);
    }
    return bakedTail.atLeastSeconds;
}

function resolveClipBeatBounds(clips: readonly Clip[]): { startBeat: number; endBeat: number } {
    let startBeat = Infinity;
    let endBeat = -Infinity;
    for (const context of clips) {
        if (context.startBeat < startBeat) {
            startBeat = context.startBeat;
        }
        if (context.endBeat > endBeat) {
            endBeat = context.endBeat;
        }
    }
    if (startBeat === Infinity) {
        startBeat = 0;
    }
    if (endBeat === -Infinity) {
        endBeat = 1;
    }
    return { startBeat, endBeat };
}

export function flattenTrack(trackId: string): boolean {
    const target = resolveEligibleClipWriteTarget({ trackId });
    if (target.status !== 'eligible') {
        return false;
    }

    const state = trackStore.value;
    if (!state) {
        return false;
    }

    const track = state.tracks.find((candidate) => candidate.id === target.trackId);
    if (!track || track.freezeState.status !== 'frozen') {
        return false;
    }

    const { frozenBufferId } = track.freezeState;
    if (!frozenBufferId) {
        return false;
    }

    const { startBeat, endBeat } = resolveClipBeatBounds(track.clips);

    // Flatten judges by a different rule from freeze and bounce, on purpose.
    //
    // Those two observe what their own render scheduled. Flatten has no render
    // to observe: it may be handed a buffer baked in another session, by
    // another build, or by another machine through a loaded project — the case
    // the freeze-side guard structurally cannot cover. Reconstructing "should
    // this have sounded?" from the track alone would be exactly the prediction
    // that guard was rebuilt to avoid.
    //
    // So it asks a question it can answer without any model: would this write
    // trade the track's clips and devices for a clip containing no audio at
    // all? That outcome has no legitimate value — a user who wants an empty
    // track deletes the clips — so refusing costs nothing even in the cases
    // where the silence was deliberate. A buffer absent from the cache cannot
    // be read, and is left to the existing behaviour.
    const frozenBuffer = audioBufferCache.get(frozenBufferId);
    if (frozenBuffer && isSilentAudioBuffer(frozenBuffer)) {
        notifyUser(
            `Track "${track.name}" is frozen to a buffer that contains no audio. Flatten stopped rather than ` +
                `replacing the track's clips and devices with a silent clip. Unfreeze the track to keep working ` +
                `on it, or delete its clips if it is meant to be empty.`,
            'error'
        );
        return false;
    }

    const printedLatencySeconds = resolvePrintedLatencySeconds(track, frozenBuffer);
    if (frozenBuffer !== undefined && printedLatencySeconds >= frozenBuffer.duration) {
        notifyUser(
            `Track "${track.name}" has a printed latency offset that reaches or exceeds its frozen buffer ` +
                `duration. Flatten stopped rather than replacing the track's clips and devices with a silent ` +
                `clip. Unfreeze the track to keep working on it, or re-freeze it.`,
            'error'
        );
        return false;
    }
    const effectiveTailSeconds = resolveEffectiveTailSeconds(track, printedLatencySeconds);
    const skipMicroFadeOut = shouldSkipFlattenMicroFadeOut(track, endBeat, effectiveTailSeconds, frozenBuffer);
    const newClip = buildFlattenedClip({
        trackId: target.trackId,
        trackName: track.name,
        color: track.color,
        startBeat,
        endBeat,
        frozenBufferId,
        frozenTailSeconds: effectiveTailSeconds,
        printedLatencySeconds,
        skipMicroFadeOut,
    });

    const altId = `alt-flatten-${crypto.randomUUID().slice(0, 8)}`;
    const clearedRoutes = captureFlattenMidiRouteClearing(state.tracks, target.trackId);
    updateTrack(target.trackId, (time) => ({
        ...time,
        kind: 'audio',
        clips: [newClip],
        devices: [],
        frozen: false,
        frozenBufferId: undefined,
        freezeState: { status: 'unfrozen' },
        activeAlternativeId: altId,
        alternatives: [{ id: altId, name: 'Flattened', clips: [newClip] }],
        midiOutputTrackId: null,
    }));
    const otherClearedTrackIds = new Set(
        clearedRoutes.map((patch) => patch.trackId).filter((trackId) => trackId !== target.trackId)
    );
    if (otherClearedTrackIds.size > 0) {
        const current = trackStore.value;
        if (current) {
            trackStore.set({
                ...current,
                tracks: current.tracks.map((candidate) =>
                    otherClearedTrackIds.has(candidate.id) ? { ...candidate, midiOutputTrackId: null } : candidate
                ),
            });
        }
    }
    return true;
}
