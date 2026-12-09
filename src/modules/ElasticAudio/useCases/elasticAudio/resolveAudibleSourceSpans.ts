import {
    DEFAULT_TEMPO_BPM,
    readSecondsAtBeat,
    readTempoAtBeat,
    tempoMapStore,
    transportStore,
    type TempoSourceClock,
} from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';
import { projectAudioLoopPassSegments, resolveAudioSourceOffsetSeconds } from '#/utils/audioSourceTime';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

type SourceSpanBeats = { startBeats: number; endBeats: number };

type AudibleClip = Parameters<typeof resolveAudioSourceOffsetSeconds>[0] &
    Parameters<typeof projectAudioLoopPassSegments>[0]['clip'] & {
        endBeat: number;
        loopLength?: number;
        clipStartTempo?: number;
        stretchMode?: string;
        stretchRatio?: number;
    };

type LoopedSpansInput = {
    clip: AudibleClip;
    sourceTempo: number;
    ratio: number;
    tempoAtClipStart: number;
    clock: TempoSourceClock;
};

function currentTransportClock(): TempoSourceClock {
    return {
        tempo: transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM,
        changes: tempoMapStore.value?.changes ?? [],
    };
}

// Same gate and bound playback applies (`scheduleAudioClips`, `audioWaveformSpan`): an off clip
// ignores its stored ratio.
function resolvePlaybackStretchRatio(clip: Pick<AudibleClip, 'stretchMode' | 'stretchRatio'>): number {
    if (!clip.stretchMode || clip.stretchMode === 'off') {
        return 1;
    }
    return boundStretchRatio(clip.stretchRatio ?? 1);
}

function mergeSpans(spans: readonly SourceSpanBeats[]): SourceSpanBeats[] {
    const merged: SourceSpanBeats[] = [];
    for (const span of [...spans].sort((a, b) => a.startBeats - b.startBeats)) {
        const last = merged[merged.length - 1];
        if (last && span.startBeats <= last.endBeats) {
            last.endBeats = Math.max(last.endBeats, span.endBeats);
        } else {
            merged.push({ startBeats: span.startBeats, endBeats: span.endBeats });
        }
    }
    return merged;
}

function resolveLoopedSourceSpans({
    clip,
    sourceTempo,
    ratio,
    tempoAtClipStart,
    clock,
}: LoopedSpansInput): SourceSpanBeats[] {
    const clipBeats = clip.endBeat - clip.startBeat;
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clipBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    function secondsAtBeat(beat: number): number {
        return readSecondsAtBeat({ beat, clock });
    }
    const spans: SourceSpanBeats[] = [];
    for (let iteration = 0; iteration < loop.iterationCount; iteration++) {
        const iterationStartBeat = clip.startBeat + iteration * loop.loopLengthBeats;
        const segments = projectAudioLoopPassSegments({
            clip,
            loopLengthBeats: loop.loopLengthBeats,
            iterationStartBeat,
            iterationEndBeat: Math.min(clip.endBeat, iterationStartBeat + loop.loopLengthBeats),
            stretchRatio: ratio,
            tempoAtClipStart,
            secondsAtBeat,
        });
        for (const segment of segments) {
            const segmentStartBeat = iterationStartBeat + segment.startOffsetBeats;
            const segmentEndBeat = iterationStartBeat + segment.endOffsetBeats;
            const segmentDurationSeconds = secondsBetweenBeats(
                clock.changes,
                segmentStartBeat,
                segmentEndBeat,
                clock.tempo
            );
            const startBeats = (segment.sourceStartSeconds * sourceTempo) / 60;
            spans.push({
                startBeats,
                endBeats: startBeats + (segmentDurationSeconds * ratio * sourceTempo) / 60,
            });
        }
    }
    return spans;
}

/** Project playback into the editor's stable source beat frame without changing saved marker beats. */
export function resolveAudibleSourceSpans(
    clip: AudibleClip | null,
    sourceTempo: number,
    clock: TempoSourceClock = currentTransportClock()
): SourceSpanBeats[] {
    if (!clip) {
        return [];
    }
    const ratio = resolvePlaybackStretchRatio(clip);
    const tempoAtClipStart = clip.clipStartTempo ?? readTempoAtBeat({ beat: clip.startBeat, clock });
    const offsetSeconds = resolveAudioSourceOffsetSeconds(clip, tempoAtClipStart);
    const offsetBeats = (offsetSeconds * sourceTempo) / 60;
    const singleDurationSeconds = secondsBetweenBeats(clock.changes, clip.startBeat, clip.endBeat, clock.tempo);
    const single = [
        {
            startBeats: offsetBeats,
            endBeats: offsetBeats + (singleDurationSeconds * ratio * sourceTempo) / 60,
        },
    ];
    if (!clip.loopEnabled) {
        return single;
    }
    const spans = resolveLoopedSourceSpans({ clip, sourceTempo, ratio, tempoAtClipStart, clock });
    return spans.length > 0 ? mergeSpans(spans) : single;
}
