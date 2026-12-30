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

const LEAD_BEATS = 4;
const EMPTY_CONTENT_BEATS = 16;

export type WaveformTimelineInput = {
    clip: Clip | null;
    warpState: WarpStateLike;
    sourceDurationSeconds: number | null;
    clock: TempoSourceClock;
};

/** The waveform editor's axis: song beats, and the source second each one reads. */
export type WaveformTimeline = {
    clipWindow: { startBeat: number; endBeat: number } | null;
    contentStartBeat: number;
    contentEndBeat: number;
    /** The song beat of warped file beat 0. */
    fileOriginBeat: number;
    stretchRatio: number;
    heardSourceSecondsAt: (beat: number) => number | null;
    recordedSourceSecondsAt: (beat: number) => number | null;
    songBeatOfFileBeat: (fileBeat: number) => number;
    fileBeatAt: (songBeat: number) => number;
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

const EMPTY_TIMELINE: WaveformTimeline = {
    clipWindow: null,
    contentStartBeat: 0,
    contentEndBeat: EMPTY_CONTENT_BEATS,
    fileOriginBeat: 0,
    stretchRatio: 1,
    heardSourceSecondsAt: () => null,
    recordedSourceSecondsAt: () => null,
    songBeatOfFileBeat: (fileBeat) => fileBeat,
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

function createPassLookup(read: SourceRead): (beat: number) => AudioLoopPassAnchoredSegment | undefined {
    const { clip, rate, tempoAtClipStart, secondsAtBeat } = read;
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const passes = new Map<number, AudioLoopPassAnchoredSegment[]>();

    return (beat) => {
        const passed = Math.floor((beat - clip.startBeat) / loop.loopLengthBeats);
        const iteration = Math.max(0, Math.min(loop.iterationCount - 1, passed));
        const iterationStartBeat = clip.startBeat + iteration * loop.loopLengthBeats;

        let segments = passes.get(iteration);
        if (!segments) {
            segments = projectAudioLoopPassAnchoredSegments({
                clip,
                loopLengthBeats: loop.loopLengthBeats,
                iterationStartBeat,
                iterationEndBeat: Math.min(clip.endBeat, iterationStartBeat + loop.loopLengthBeats),
                stretchRatio: rate,
                tempoAtClipStart,
                secondsAtBeat,
            });
            passes.set(iteration, segments);
        }

        const offset = beat - iterationStartBeat;
        return segments.find((segment) => offset < segment.endOffsetBeats) ?? segments.at(-1);
    };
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

export function buildWaveformTimeline(input: WaveformTimelineInput): WaveformTimeline {
    const { clip, sourceDurationSeconds, warpState, clock } = input;
    if (!clip || sourceDurationSeconds === null || !(sourceDurationSeconds > 0)) {
        return EMPTY_TIMELINE;
    }

    const read = createSourceRead(clip, input, sourceDurationSeconds);
    const { startBeat, endBeat } = clip;
    const looped = clip.loopEnabled ?? false;
    const passAt = createPassLookup(read);
    const headSeconds =
        passAt(startBeat)?.anchorSourceSeconds ?? resolveAudioSourceOffsetSeconds(clip, read.tempoAtClipStart);

    const fileTempo = resolveFileTempo(warpState, clock, read.tempoAtClipStart);
    let headFileBeat = (headSeconds * fileTempo) / 60;
    if (read.map) {
        headFileBeat = warpedBeatAtSource(read.map, headSeconds);
    }
    const fileOriginBeat = startBeat - headFileBeat;

    const heardSourceSecondsAt = (beat: number): number | null => {
        const segment = passAt(beat);
        if (beat < startBeat || beat > endBeat || !segment) {
            return null;
        }
        return withinSource(read, sourceFromAnchor(read, segment.anchorBeat, segment.anchorSourceSeconds, beat));
    };
    const recordedSourceSecondsAt = (beat: number): number | null => {
        if (looped) {
            return heardSourceSecondsAt(beat);
        }
        return withinSource(read, sourceFromAnchor(read, startBeat, headSeconds, beat));
    };

    let firstRecordedBeat = startBeat;
    let lastRecordedBeat = endBeat;
    if (!looped) {
        firstRecordedBeat = beatAtLineSource(read, headSeconds, 0);
        lastRecordedBeat = beatAtLineSource(read, headSeconds, sourceDurationSeconds);
    }

    return {
        clipWindow: { startBeat, endBeat },
        contentStartBeat: Math.min(firstRecordedBeat, Math.max(0, startBeat - LEAD_BEATS)),
        contentEndBeat: Math.max(lastRecordedBeat, endBeat) + LEAD_BEATS,
        fileOriginBeat,
        stretchRatio: read.rate,
        heardSourceSecondsAt,
        recordedSourceSecondsAt,
        songBeatOfFileBeat: (fileBeat) => fileOriginBeat + fileBeat,
        fileBeatAt: (songBeat) => {
            const seconds = recordedSourceSecondsAt(songBeat);
            if (read.map || seconds === null) {
                return Math.max(0, songBeat - fileOriginBeat);
            }
            return (seconds * fileTempo) / 60;
        },
    };
}
