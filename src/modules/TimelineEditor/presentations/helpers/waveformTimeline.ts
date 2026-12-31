import { type Clip } from '#/modules/Arrangement/stores';
import { readSecondsAtBeat, readTempoAtBeat, type TempoSourceClock } from '#/modules/Transport/stores';
import { beatAtSecondsFromAnchor } from '#/modules/Transport/useCases';
import {
    type AudioLoopPassAnchoredSegment,
    projectAudioLoopPassAnchoredSegments,
    resolveAudioSourceOffsetSeconds,
} from '#/utils/audioSourceTime';
import {
    resolveWarpMap,
    sourceAtTimelineBeat,
    timelineBeatAtSource,
    warpedBeatAtSource,
    type WarpMap,
    type WarpStateLike,
} from '#/utils/audioWarpMap';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { createHeardFadeGain } from './waveformFades';

const LEAD_BEATS = 4;
const EMPTY_CONTENT_BEATS = 16;
const SAME_BEAT = 1e-6;
/** How far before the first sample a beat can round to and still read it. */
const START_TOLERANCE_SECONDS = 1e-6;

export type WaveformTimelineInput = {
    clip: Clip | null;
    warpState: WarpStateLike;
    sourceDurationSeconds: number | null;
    clock: TempoSourceClock;
};

/** One stretch of a loop pass that reads the source on from a single anchor. An unlooped clip has one. */
export type PassId = { iteration: number; segment: number };

type BeatPair = { originalBeat: number; warpedBeat: number };

export type PlacedMarker<Marker> = {
    marker: Marker;
    /** Where the marker is heard, in song beats. */
    beat: number;
    /** Where its recorded position is heard without the warp. */
    originalBeat: number;
    /** The warped file beats this pass shows run from the first to the last. */
    pass: { id: PassId; originBeat: number; firstFileBeat: number; lastFileBeat: number };
};

/** The waveform editor's axis: song beats, and the source second each one reads. */
export type WaveformTimeline = {
    clipWindow: { startBeat: number; endBeat: number } | null;
    contentStartBeat: number;
    contentEndBeat: number;
    /** Where a view of this clip begins: just before the clip, however far back the recording starts. */
    openingBeat: number;
    stretchRatio: number;
    heardSourceSecondsAt: (beat: number) => number | null;
    /** The source second a beat of the clip reads, also where that falls outside the recording. */
    passSourceSecondsAt: (beat: number) => number | null;
    /** The song beats at which the first pass takes up its source anew, its start among them. */
    firstPassBeats: readonly number[];
    /** The clip gain and fades heard at a beat inside the clip. */
    heardFadeGainAt: (beat: number) => number;
    recordedSourceSecondsAt: (beat: number) => number | null;
    /** Every place between the two beats where a marker's sound is heard. */
    placeMarkers: <Marker extends BeatPair>(
        markers: readonly Marker[],
        fromBeat: number,
        toBeat: number
    ) => PlacedMarker<Marker>[];
    /** The song beat of warped file beat 0, as one pass reads it. */
    originBeatOfPass: (id: PassId) => number;
    /** The warped file beat under a song beat, or null where no marker can go. */
    fileBeatAt: (songBeat: number) => number | null;
};

type ClockReads = {
    secondsAtBeat: (beat: number) => number;
    beatAtSeconds: (seconds: number) => number;
};

type SourceRead = ClockReads & {
    clip: Clip;
    map: WarpMap | null;
    rate: number;
    tempoAtClipStart: number;
    durationSeconds: number;
};

type LoopWalk = {
    loopLengthBeats: number;
    iterationCount: number;
    iterationStartBeat: (iteration: number) => number;
    segmentsOf: (iteration: number) => AudioLoopPassAnchoredSegment[];
    segmentAt: (beat: number) => AudioLoopPassAnchoredSegment | undefined;
};

type MarkerPass = {
    id: PassId;
    startBeat: number;
    endBeat: number;
    originBeat: number;
    originalOriginBeat: number;
};

type AnchorOrigins = Pick<MarkerPass, 'originBeat' | 'originalOriginBeat'>;

type BeatSpan = { fromBeat: number; toBeat: number };

const WHOLE_AXIS = { id: { iteration: 0, segment: 0 }, startBeat: -Infinity, endBeat: Infinity };

function placeOnPasses<Marker extends BeatPair>(
    markers: readonly Marker[],
    passes: MarkerPass[],
    fromBeat: number,
    toBeat: number
): PlacedMarker<Marker>[] {
    return passes.flatMap((pass) =>
        markers.flatMap((marker) => {
            const beat = pass.originBeat + marker.warpedBeat;
            // A marker on the opening or closing line of a pass stays in reach there.
            const outsidePass = beat < pass.startBeat - SAME_BEAT || beat > pass.endBeat + SAME_BEAT;
            if (outsidePass || beat < fromBeat || beat > toBeat) {
                return [];
            }
            return [
                {
                    marker,
                    beat,
                    originalBeat: pass.originalOriginBeat + marker.originalBeat,
                    pass: {
                        id: pass.id,
                        originBeat: pass.originBeat,
                        firstFileBeat: Math.max(0, pass.startBeat - pass.originBeat),
                        lastFileBeat: pass.endBeat - pass.originBeat,
                    },
                },
            ];
        })
    );
}

const EMPTY_TIMELINE: WaveformTimeline = {
    clipWindow: null,
    contentStartBeat: 0,
    contentEndBeat: EMPTY_CONTENT_BEATS,
    openingBeat: 0,
    stretchRatio: 1,
    heardSourceSecondsAt: () => null,
    passSourceSecondsAt: () => null,
    firstPassBeats: [],
    heardFadeGainAt: () => 1,
    recordedSourceSecondsAt: () => null,
    placeMarkers: (markers, fromBeat, toBeat) =>
        placeOnPasses(markers, [{ ...WHOLE_AXIS, originBeat: 0, originalOriginBeat: 0 }], fromBeat, toBeat),
    originBeatOfPass: () => 0,
    fileBeatAt: (songBeat) => Math.max(0, songBeat),
};

// Before beat 0 the tempo of beat 0 carries on.
function createClockReads(clock: TempoSourceClock): ClockReads {
    const tempoAtZero = readTempoAtBeat({ beat: 0, clock });

    return {
        secondsAtBeat: (beat) => {
            if (beat < 0) {
                return (beat * 60) / tempoAtZero;
            }
            return readSecondsAtBeat({ beat, clock });
        },
        beatAtSeconds: (seconds) => {
            if (seconds < 0) {
                return (seconds * tempoAtZero) / 60;
            }
            return beatAtSecondsFromAnchor(clock.changes, 0, seconds, clock.tempo);
        },
    };
}

function createLoopWalk(read: SourceRead): LoopWalk {
    const { clip, rate, tempoAtClipStart, secondsAtBeat } = read;
    const { loopLengthBeats, iterationCount } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const passes = new Map<number, AudioLoopPassAnchoredSegment[]>();
    const iterationStartBeat = (iteration: number): number => clip.startBeat + iteration * loopLengthBeats;

    const segmentsOf = (iteration: number): AudioLoopPassAnchoredSegment[] => {
        let segments = passes.get(iteration);
        if (!segments) {
            const startBeat = iterationStartBeat(iteration);
            segments = projectAudioLoopPassAnchoredSegments({
                clip,
                loopLengthBeats,
                iterationStartBeat: startBeat,
                iterationEndBeat: Math.min(clip.endBeat, startBeat + loopLengthBeats),
                stretchRatio: rate,
                tempoAtClipStart,
                secondsAtBeat,
            });
            passes.set(iteration, segments);
        }
        return segments;
    };

    const segmentAt = (beat: number): AudioLoopPassAnchoredSegment | undefined => {
        const passed = Math.floor((beat - clip.startBeat) / loopLengthBeats);
        const iteration = Math.max(0, Math.min(iterationCount - 1, passed));
        const offset = beat - iterationStartBeat(iteration);
        const segments = segmentsOf(iteration);
        return segments.find((segment) => offset < segment.endOffsetBeats) ?? segments.at(-1);
    };

    return { loopLengthBeats, iterationCount, iterationStartBeat, segmentsOf, segmentAt };
}

function sourceFromAnchor(read: SourceRead, anchorBeat: number, anchorSeconds: number, beat: number): number {
    if (read.map) {
        return sourceAtTimelineBeat(read.map, anchorBeat, anchorSeconds, beat);
    }
    return anchorSeconds + (read.secondsAtBeat(beat) - read.secondsAtBeat(anchorBeat)) * read.rate;
}

function withinSource(read: SourceRead, seconds: number): number | null {
    if (seconds < 0 || seconds > read.durationSeconds) {
        return null;
    }
    return seconds;
}

function beatAtLineSource(read: SourceRead, headSeconds: number, seconds: number): number {
    const { clip, map, rate } = read;
    if (map) {
        return timelineBeatAtSource(map, clip.startBeat, headSeconds, seconds);
    }
    return read.beatAtSeconds(read.secondsAtBeat(clip.startBeat) + (seconds - headSeconds) / rate);
}

function fileBeatAtSource(read: SourceRead, fileTempo: number, seconds: number): number {
    if (read.map) {
        return warpedBeatAtSource(read.map, seconds);
    }
    return (seconds * fileTempo) / 60;
}

// Where file beat 0 falls for a read that is at `anchorSeconds` on `anchorBeat`, warped and as recorded.
function originsAt(read: SourceRead, fileTempo: number, anchorBeat: number, anchorSeconds: number): AnchorOrigins {
    return {
        originBeat: anchorBeat - fileBeatAtSource(read, fileTempo, anchorSeconds),
        originalOriginBeat: anchorBeat - (anchorSeconds * fileTempo) / 60,
    };
}

function loopPasses(read: SourceRead, walk: LoopWalk, fileTempo: number, span: BeatSpan): MarkerPass[] {
    const { startBeat, endBeat } = read.clip;
    const iterationAt = (beat: number): number =>
        Math.floor((Math.max(startBeat, Math.min(endBeat, beat)) - startBeat) / walk.loopLengthBeats);
    const last = Math.min(walk.iterationCount - 1, iterationAt(span.toBeat));

    const passes: MarkerPass[] = [];
    for (let iteration = Math.min(last, iterationAt(span.fromBeat)); iteration <= last; iteration++) {
        const iterationStart = walk.iterationStartBeat(iteration);
        for (const [segment, part] of walk.segmentsOf(iteration).entries()) {
            passes.push({
                id: { iteration, segment },
                startBeat: iterationStart + part.startOffsetBeats,
                endBeat: iterationStart + part.endOffsetBeats,
                ...originsAt(read, fileTempo, part.anchorBeat, part.anchorSourceSeconds),
            });
        }
    }
    return passes;
}

// A first marker is stored against the clip-start tempo, so an unmarked clip has to count in that tempo too.
function resolveFileTempo(warpState: WarpStateLike, clock: TempoSourceClock, tempoAtClipStart: number): number {
    if (warpState.originalTempo !== null && warpState.originalTempo > 0) {
        return warpState.originalTempo;
    }
    if (warpState.markers.length === 0) {
        return tempoAtClipStart;
    }
    return clock.tempo;
}

function createSourceRead(clip: Clip, input: WaveformTimelineInput, durationSeconds: number): SourceRead {
    const { warpState, clock } = input;
    let rate = 1;
    if (clip.stretchMode && clip.stretchMode !== 'off') {
        rate = boundStretchRatio(clip.stretchRatio ?? 1);
    }

    return {
        ...createClockReads(clock),
        clip,
        map: resolveWarpMap(warpState, clock.tempo),
        rate,
        tempoAtClipStart: readTempoAtBeat({ beat: clip.startBeat, clock }),
        durationSeconds,
    };
}

type MarkerAxisInput = {
    read: SourceRead;
    walk: LoopWalk;
    fileTempo: number;
    headSeconds: number;
};

// An unlooped clip has one origin over the whole axis; a loop has one for each anchor its passes read from.
function createMarkerAxis(input: MarkerAxisInput): Pick<WaveformTimeline, 'placeMarkers' | 'originBeatOfPass'> {
    const { read, walk, fileTempo, headSeconds } = input;
    const looped = read.clip.loopEnabled ?? false;
    const headPass: MarkerPass = { ...WHOLE_AXIS, ...originsAt(read, fileTempo, read.clip.startBeat, headSeconds) };

    return {
        placeMarkers: (markers, fromBeat, toBeat) => {
            let passes = [headPass];
            if (looped) {
                passes = loopPasses(read, walk, fileTempo, { fromBeat, toBeat });
            }
            return placeOnPasses(markers, passes, fromBeat, toBeat);
        },
        originBeatOfPass: ({ iteration, segment }) => {
            if (!looped) {
                return headPass.originBeat;
            }
            const part = walk.segmentsOf(iteration)[segment];
            if (!part) {
                return headPass.originBeat;
            }
            return originsAt(read, fileTempo, part.anchorBeat, part.anchorSourceSeconds).originBeat;
        },
    };
}

export function buildWaveformTimeline(input: WaveformTimelineInput): WaveformTimeline {
    const { clip, sourceDurationSeconds, warpState, clock } = input;
    if (!clip || sourceDurationSeconds === null || !(sourceDurationSeconds > 0)) {
        return EMPTY_TIMELINE;
    }

    const read = createSourceRead(clip, input, sourceDurationSeconds);
    const { startBeat, endBeat } = clip;
    const looped = clip.loopEnabled ?? false;
    const walk = createLoopWalk(read);
    const headSeconds =
        walk.segmentAt(startBeat)?.anchorSourceSeconds ?? resolveAudioSourceOffsetSeconds(clip, read.tempoAtClipStart);
    const fileTempo = resolveFileTempo(warpState, clock, read.tempoAtClipStart);

    const lineSecondsAt = (beat: number): number => sourceFromAnchor(read, startBeat, headSeconds, beat);
    const passSecondsAt = (beat: number): number | null => {
        const segment = walk.segmentAt(beat);
        if (beat < startBeat || beat > endBeat || !segment) {
            return null;
        }
        return sourceFromAnchor(read, segment.anchorBeat, segment.anchorSourceSeconds, beat);
    };
    const heardSourceSecondsAt = (beat: number): number | null => {
        const seconds = passSecondsAt(beat);
        if (seconds === null) {
            return null;
        }
        return withinSource(read, seconds);
    };
    const recordedSourceSecondsAt = (beat: number): number | null => {
        if (looped) {
            return heardSourceSecondsAt(beat);
        }
        return withinSource(read, lineSecondsAt(beat));
    };

    let firstRecordedBeat = startBeat;
    let lastRecordedBeat = endBeat;
    if (!looped) {
        firstRecordedBeat = beatAtLineSource(read, headSeconds, 0);
        lastRecordedBeat = beatAtLineSource(read, headSeconds, sourceDurationSeconds);
    }

    const contentStartBeat = Math.min(firstRecordedBeat, Math.max(0, startBeat - LEAD_BEATS));
    return {
        clipWindow: { startBeat, endBeat },
        contentStartBeat,
        contentEndBeat: Math.max(lastRecordedBeat, endBeat) + LEAD_BEATS,
        openingBeat: Math.max(contentStartBeat, startBeat - LEAD_BEATS),
        stretchRatio: read.rate,
        heardSourceSecondsAt,
        passSourceSecondsAt: passSecondsAt,
        firstPassBeats: walk.segmentsOf(0).map((segment) => startBeat + segment.startOffsetBeats),
        heardFadeGainAt: createHeardFadeGain({ ...read, ...walk }),
        recordedSourceSecondsAt,
        ...createMarkerAxis({ read, walk, fileTempo, headSeconds }),
        fileBeatAt: (songBeat) => {
            let seconds: number | null = lineSecondsAt(songBeat);
            if (looped) {
                seconds = passSecondsAt(songBeat);
            }
            if (seconds === null || seconds < -START_TOLERANCE_SECONDS) {
                return null;
            }
            return Math.max(0, fileBeatAtSource(read, fileTempo, seconds));
        },
    };
}
