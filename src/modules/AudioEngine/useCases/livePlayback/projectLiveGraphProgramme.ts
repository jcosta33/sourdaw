/**
 * The live session's programme: which material each strip plays, and when
 * (#3068, D3.c.4b).
 *
 * `projectLiveGraphTopology` says what the graph *is*; this says what it
 * *plays*. The two are separate producers because they fail differently — a
 * missing strip is a graph that is not the project, while a missing playback
 * is a strip that is silent — and because only this half needs a clock.
 *
 * ── One arithmetic, shared with the export ────────────────────────────────
 *
 * Every number here comes from `projectOfflineAudioClipPlaybacks`, the same
 * projector `renderOfflineWithNativeEngine` schedules the bounce from, over
 * the same comped clip set (`resolveTrackClipsWithComping`) and the same
 * latency compensation (`getCompensationDelay`). That is not tidiness: the
 * live engine and the bounce are meant to be the same render, and a second
 * copy of loop expansion, trim, fade and source-offset arithmetic is exactly
 * how they stop being one. `projectLiveGraphProgrammeParity.spec.ts` renders
 * both projections through the one offline renderer and requires them
 * bit-identical.
 *
 * ── A frozen track plays its bake, and nothing else ───────────────────────
 *
 * `scheduleTrackClips` is the law: a frozen track's clips are not scheduled at
 * all, its baked buffer is, and that buffer is connected *past* the device
 * chain — the processing is already inside it, so running the chain again
 * would print it twice. The native strip has no per-source chain bypass, so
 * the same law is expressed by building the strip with no chain at all
 * ({@link frozenBake}, and the device drop in `projectLiveGraphTopology`).
 *
 * The bake is anchored the way `scheduleFrozenTrack` renders it: from the
 * track's earliest clip start, not from timeline zero. A live session has no
 * region, so there is nothing to trim against — the bake starts where the
 * track's content starts and runs for as long as it was baked.
 *
 * ── Per-clip exclusions, all visible ──────────────────────────────────────
 *
 * Every exclusion below shares one law: the cost of what this producer cannot
 * carry is *that clip*, never the session. A `schedule-clip` the engine refuses
 * takes the whole batch down with it, so a batch that would be refused is a
 * play button that starts no engine at all — and one pathological clip must not
 * be able to do that to a project.
 *
 * A clip whose material is not in the buffer cache is dropped for the
 * narrower reason that there is nothing to register into the native sample
 * pool, and a `schedule-clip` naming a sample the pool does not hold is
 * refused by name.
 *
 * A clip whose loop expansion does not fit its strip's remaining native clip
 * capacity is dropped whole. The verdict comes from
 * `admitNativeClipExpansion`, which the export leg asks the same question of: a
 * ceiling applied on one side only is a clip that plays in the bounce and is
 * silent here.
 *
 * A MIDI clip is never a `schedule-clip`: an instrument renders notes, not a
 * sample, so a MIDI clip is skipped here rather than turned into a rest. Which
 * carrier renders it is the question `nativeMidiNoteSink` answers — the
 * engine when it already holds the instrument the notes address (#3892), Web
 * Audio otherwise (#3122). Skipped is not silent either way, and the producer
 * names every strip left to Web Audio in `webVoicedStripIds`: an empty native
 * entry means "nothing native to play" rather than "nothing to play", and a
 * reader that cannot tell the two apart gates the Web Audio strip that was
 * voicing the material out of the mix.
 */

import { clipHasActiveGainEnvelope, type Track } from '#/modules/Arrangement/stores';
import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import { type AudioGraphClipPlayback } from '../../models/AudioGraphBackend';
import {
    type OfflinePpqEndpointProjector,
    type OfflineTempoAtBeatResolver,
} from '../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { isMidiTransformDevice } from '../deviceCapabilities/isMidiTransformDevice';
import { admitNativeClipExpansion, MAX_NATIVE_TRACK_CLIPS } from '../offlineRender/admitNativeClipExpansion';
import { projectNativeClipFade } from '../offlineRender/projectNativeClipFade';
import { projectOfflineAudioClipPlaybacks } from '../offlineRender/projectOfflineAudioClipPlaybacks';
import { renderTempoTimeline } from '../offlineRender/renderTempoTimeline';
import { resolveTrackClipsWithComping } from '../offlineRender/resolveTrackClipsWithComping';

import { frozenBake } from './frozenBake';
import { isLiveClip, LIVE_REGION_START_BEAT } from './isLiveClip';
import { loopSeamFrames, type LoopSeconds } from './loopSeamFrames';
import { nativeMidiNoteSink } from './nativeMidiNoteSink';
import { splitPlaybackAtLoopSeam } from './splitPlaybackAtLoopSeam';

export type LiveGraphProgrammeExclusion = Readonly<{
    stripId: string;
    /** The clip that was dropped, or the track id for a frozen bake. */
    subjectId: string;
    reason: string;
    /**
     * Set when the clip was dropped because its parts do not fit the strip's
     * native clip slots: the one exclusion a loop edit can cause, which a
     * re-placement refuses rather than drop a clip the play is sounding.
     */
    cause?: 'clip-capacity';
}>;

export type LiveGraphProgrammeInput = Readonly<{
    /** Every track and bus the session builds a strip for, in project order. */
    stripTracks: readonly Track[];
    /**
     * The instances the native engine currently owns, from {@link readAttachedEngineInstanceIds}.
     *
     * What decides whether a MIDI strip's notes are still Web Audio's: the
     * engine takes them only when it already holds the instrument they address
     * ({@link nativeMidiNoteSink}).
     */
    attachedInstanceIds: ReadonlySet<string>;
    sampleRate: number;
    defaultTempo: number;
    changes: Parameters<OfflinePpqEndpointProjector>[0]['changes'];
    projectPpqEndpoints: OfflinePpqEndpointProjector;
    resolveTempoAtBeat: OfflineTempoAtBeatResolver;
    /** Decoded material by id — `audioBufferCache.get` in production. */
    readBuffer: (bufferId: string) => AudioBuffer | undefined;
    /** The strip's latency compensation, in seconds. */
    compensationDelaySeconds: (stripId: string) => number;
    /**
     * The loop the engine plays, on the programme's clock, or `null` when it
     * does not loop. A compensated clip meeting its seam is split by the
     * seam law (`splitPlaybackAtLoopSeam`), so only this live programme reads
     * it: the export has no loop and keeps its placement.
     */
    loopRegion: LoopSeconds | null;
}>;

export type LiveGraphProgramme = Readonly<{
    /** Flat project clock used by the live projection, absent when unknown or non-flat. */
    flatTempoBpm?: number;
    /** What each strip plays. A strip with nothing to play is absent. */
    playbacksByStripId: ReadonlyMap<string, readonly AudioGraphClipPlayback[]>;
    /** Strips whose device chain the programme replaces — the frozen ones. */
    bakedStripIds: ReadonlySet<string>;
    /**
     * Strips holding at least one live clip this producer did not admit as a
     * native playback: a MIDI clip whose instrument the engine does not hold,
     * which is voiced on the Web Audio path; an audio clip with no decoded
     * material or no buffer id; a clip refused by the expansion ceiling; or a
     * frozen track whose bake is not loaded. Such a strip has material only Web
     * Audio voices, so the carrier law must not read its empty native entry as
     * nothing to sound.
     *
     * A MIDI clip on a strip the engine *does* voice is absent from this set
     * even though it is absent from `playbacksByStripId` too: the native
     * carrier plays it through `schedule-midi` rather than `schedule-clip`
     * (#3892), so naming it here would gate that strip onto Web Audio and
     * silence the plugin.
     */
    webVoicedStripIds: ReadonlySet<string>;
    /** Everything this projection could not carry, and why. */
    exclusions: readonly LiveGraphProgrammeExclusion[];
    /**
     * The compensation each track's clips were placed with. The notes of the
     * same play read it back, so a delay that moves afterwards (a device
     * inserted mid-roll) cannot move a strip's notes away from its clips.
     */
    compensationDelaysByStripId: ReadonlyMap<string, number>;
}>;

/**
 * How far the programme reaches, in seconds.
 *
 * The bound `projectOfflineAudioClipPlaybacks` takes is a render's own length;
 * a live session has no length, so the horizon is the project's content end —
 * past which there is nothing left to schedule anyway. Stated as the content
 * end rather than as `Infinity` because the projector compares against it, and
 * a non-finite bound would put `NaN` into the loop expansion's arithmetic.
 */
function programmeHorizonSeconds(input: {
    clipTracks: readonly Track[];
    projectBeatToSeconds: (beat: number) => number;
    readBuffer: (bufferId: string) => AudioBuffer | undefined;
    compensationDelaysByStripId: ReadonlyMap<string, number>;
}): number {
    const { clipTracks, projectBeatToSeconds, readBuffer, compensationDelaysByStripId } = input;
    let horizon = 0;
    for (const track of clipTracks) {
        // Content ends where it is heard: a compensated strip's last clip
        // starts its delay later, and a horizon short of that drops it whole.
        const delay = compensationDelaysByStripId.get(track.id) ?? 0;
        for (const clip of track.clips) {
            horizon = Math.max(horizon, projectBeatToSeconds(clip.endBeat) + delay);
        }
        const bake = frozenBake({ track, readBuffer });
        if (bake) {
            horizon = Math.max(horizon, projectBeatToSeconds(bake.startBeat) + bake.buffer.duration + delay);
        }
    }
    return horizon;
}

function shouldMarkYeastDestinationWebVoiced(
    track: Track,
    midiDestinationTrack: Track | null,
    hasYeast: boolean,
    bakedStripIds: ReadonlySet<string>
): midiDestinationTrack is Track {
    if (track.kind !== 'midi' || !hasYeast || !midiDestinationTrack || midiDestinationTrack.disabled) {
        return false;
    }
    if (midiDestinationTrack.id !== track.id && (track.muted || bakedStripIds.has(midiDestinationTrack.id))) {
        return false;
    }
    return true;
}

function bakePlayback(
    trackId: string,
    bake: NonNullable<ReturnType<typeof frozenBake>>,
    startTime: number
): AudioGraphClipPlayback {
    return {
        trackId,
        source: { sourceId: bake.bufferId, buffer: bake.buffer },
        startTime,
        sourceOffsetSeconds: 0,
        durationSeconds: bake.buffer.duration,
        playbackRate: 1,
        // The bake carries the track's clip gains already; its own level is
        // unity, and only the strip's fader shapes it.
        gain: 1,
        // A bake is one continuous take, so it carries no user fade — but its
        // edges get the same anti-click floor every other source gets, which
        // is what an empty fade on each side asks for (`AudioGraphClipFade`).
        fade: { fadeIn: {}, fadeOut: {}, microFadeSeconds: MICRO_FADE_SECONDS },
    };
}

function clipPlayback(input: {
    trackId: string;
    bufferId: string;
    buffer: AudioBuffer;
    playback: ReturnType<typeof projectOfflineAudioClipPlaybacks>[number];
}): AudioGraphClipPlayback {
    const { trackId, bufferId, buffer, playback } = input;
    return {
        trackId,
        source: { sourceId: bufferId, buffer },
        startTime: playback.startSec,
        sourceOffsetSeconds: playback.bufferOffsetSec,
        durationSeconds: playback.playDuration,
        playbackRate: playback.playbackRate,
        gain: playback.clipGainValue,
        fade: projectNativeClipFade(playback),
    };
}

export function projectLiveGraphProgramme(input: LiveGraphProgrammeInput): LiveGraphProgramme {
    const {
        stripTracks,
        attachedInstanceIds,
        sampleRate,
        defaultTempo,
        changes,
        projectPpqEndpoints,
        resolveTempoAtBeat,
        readBuffer,
        compensationDelaySeconds,
        loopRegion,
    } = input;

    function projectBeatToSeconds(beat: number): number {
        return projectPpqEndpoints({ startPpq: beat, endPpq: beat, defaultTempo, sampleRate, changes }).startSeconds;
    }
    // The flat rate at a beat, not the integrated map — a clip's source-content
    // offset answers to the tempo its material was recorded at.
    function resolveClipTempo(beat: number): number {
        return resolveTempoAtBeat({ changes, beat, defaultTempo });
    }
    // The map comp resolution writes each fragment's offset against.
    const tempoTimeline = renderTempoTimeline(projectBeatToSeconds, resolveClipTempo);

    // A bus sums; only a track plays clips, and the engine refuses a
    // `schedule-clip` addressed at a bus strip by name.
    const clipTracks = stripTracks.filter((track) => track.kind !== 'bus');
    const compensationDelaysByStripId = new Map(
        clipTracks.map((track) => [track.id, compensationDelaySeconds(track.id)] as const)
    );
    const regionStartSec = projectBeatToSeconds(LIVE_REGION_START_BEAT);
    const durationSeconds = programmeHorizonSeconds({
        clipTracks,
        projectBeatToSeconds,
        readBuffer,
        compensationDelaysByStripId,
    });

    const playbacksByStripId = new Map<string, AudioGraphClipPlayback[]>();
    const bakesByTrackId = new Map<string, ReturnType<typeof frozenBake>>();
    const bakedStripIds = new Set<string>();
    for (const track of clipTracks) {
        const bake = frozenBake({ track, readBuffer });
        bakesByTrackId.set(track.id, bake);
        if (bake) {
            bakedStripIds.add(track.id);
        }
    }
    const webVoicedStripIds = new Set<string>();
    const exclusions: LiveGraphProgrammeExclusion[] = [];

    function admit(stripId: string, playbacks: readonly AudioGraphClipPlayback[]): void {
        const existing = playbacksByStripId.get(stripId);
        if (existing) {
            existing.push(...playbacks);
            return;
        }
        playbacksByStripId.set(stripId, [...playbacks]);
    }
    // Compensation is what carries material across a seam, so the split reads
    // the strip's own delay — the one the placement already holds.
    const splitAtSeam = (playback: AudioGraphClipPlayback, delaySeconds: number): AudioGraphClipPlayback[] =>
        splitPlaybackAtLoopSeam({ playback, delaySeconds, loop: loopRegion, sampleRate });
    // A playback the seam cuts is charged the most parts a seam can cut it
    // into at this loop's length, so a loop moved under the play re-cuts it
    // inside the slots the play started with.
    const seamSlots = (parts: number, delaySeconds: number): number => {
        if (parts <= 1 || !loopRegion) {
            return parts;
        }
        const seam = loopSeamFrames(loopRegion, delaySeconds, sampleRate);
        return Math.max(parts, 3 + Math.ceil(seam.delayFrames / seam.lengthFrames));
    };

    for (const track of clipTracks) {
        const compensationDelay = compensationDelaysByStripId.get(track.id) ?? 0;
        const bake = bakesByTrackId.get(track.id);
        if (bake) {
            const startTime = Math.max(0, projectBeatToSeconds(bake.startBeat) + compensationDelay - regionStartSec);
            admit(track.id, splitAtSeam(bakePlayback(track.id, bake, startTime), compensationDelay));
            continue;
        }
        if (track.freezeState.status === 'frozen' && track.freezeState.frozenBufferId) {
            webVoicedStripIds.add(track.id);
            exclusions.push({
                stripId: track.id,
                subjectId: track.freezeState.frozenBufferId,
                reason: `track "${track.name}" is frozen but its baked buffer is not loaded`,
            });
            continue;
        }

        const midiDestinationTrack =
            track.kind === 'midi' ? resolveMidiOutputDestinationTrack(stripTracks, track) : track;
        const hasYeast = track.devices.some((device) => isMidiTransformDevice(device.type));
        const destinationNativeVoiced =
            midiDestinationTrack !== null &&
            !midiDestinationTrack.disabled &&
            !(midiDestinationTrack.id !== track.id && bakedStripIds.has(midiDestinationTrack.id)) &&
            nativeMidiNoteSink({ track: midiDestinationTrack, attachedInstanceIds, bakedStripIds }).outcome ===
                'voiced' &&
            !hasYeast;
        if (shouldMarkYeastDestinationWebVoiced(track, midiDestinationTrack, hasYeast, bakedStripIds)) {
            webVoicedStripIds.add(midiDestinationTrack.id);
        }

        // What the native strip has left to hold. Counted down across the
        // track's clips, because the engine's ceiling is the strip's and one
        // clip's expansion is what spends it.
        let remainingClipSlots = MAX_NATIVE_TRACK_CLIPS;

        for (const clip of resolveTrackClipsWithComping(track.id, track.clips, undefined, tempoTimeline)) {
            if (!isLiveClip(clip)) {
                continue;
            }
            if (clip.type !== 'audio') {
                if (!midiDestinationTrack || midiDestinationTrack.disabled) {
                    continue;
                }
                if (
                    midiDestinationTrack.id !== track.id &&
                    (track.muted || bakedStripIds.has(midiDestinationTrack.id))
                ) {
                    continue;
                }
                // An instrument the engine holds takes its notes through
                // `schedule-midi` (#3892); every other instrument programme
                // stays on the Web Audio path (#3122).
                if (!destinationNativeVoiced) {
                    webVoicedStripIds.add(midiDestinationTrack.id);
                }
                continue;
            }
            const bufferId = clip.audioBufferId;
            if (!bufferId) {
                webVoicedStripIds.add(track.id);
                continue;
            }
            const clipLabel = clip.name || clip.id;
            // Dropping a clip names its strip web-voiced as well as naming the
            // clip: the material is still in the project, and Web Audio is the
            // only carrier left that plays it.
            const excludeClip = (reason: string): void => {
                webVoicedStripIds.add(track.id);
                exclusions.push({ stripId: track.id, subjectId: clip.id, reason });
            };

            // #2865 — the native wire has no envelope vocabulary, so a clip
            // carrying an active gain envelope stays on the Web Audio carrier,
            // which schedules the drawn curve. Sending it here would sound the
            // clip at one flat level beside a gated-shut web twin that holds
            // the real curve.
            if (clipHasActiveGainEnvelope(clip.id)) {
                excludeClip(`clip "${clipLabel}" carries a gain envelope only the Web Audio carrier applies`);
                continue;
            }

            const buffer = readBuffer(bufferId);
            if (!buffer) {
                excludeClip(`clip "${clipLabel}" has no decoded material to register`);
                continue;
            }

            const projected = projectOfflineAudioClipPlaybacks({
                clip,
                bufferDurationSeconds: buffer.duration,
                regionStartBeat: LIVE_REGION_START_BEAT,
                regionStartSec,
                durationSeconds,
                compensationDelay,
                projectBeatToSeconds,
                resolveTempoAtBeat: resolveClipTempo,
            });

            const partsByPlayback = projected.map((playback) =>
                splitAtSeam(clipPlayback({ trackId: track.id, bufferId, buffer, playback }), compensationDelay)
            );
            const slots = partsByPlayback.reduce(
                (total, parts) => total + seamSlots(parts.length, compensationDelay),
                0
            );

            // Every gate below is decided over the clip's whole expansion —
            // its seam parts included, each of which is a native clip — and
            // costs the whole clip, never the batch and never half a clip.
            const expansion = admitNativeClipExpansion({ iterations: slots, remainingClipSlots });
            if (!expansion.admitted) {
                webVoicedStripIds.add(track.id);
                exclusions.push({
                    stripId: track.id,
                    subjectId: clip.id,
                    reason: `clip "${clipLabel}" on track "${track.name}": ${expansion.reason}`,
                    cause: 'clip-capacity',
                });
                continue;
            }
            remainingClipSlots -= slots;
            admit(track.id, partsByPlayback.flat());
        }
    }

    return { playbacksByStripId, bakedStripIds, webVoicedStripIds, exclusions, compensationDelaysByStripId };
}
