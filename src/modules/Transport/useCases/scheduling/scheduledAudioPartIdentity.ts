import { gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { valuesEqual } from '#/utils/structuralEquality';

import { type SourceWithFade } from '../../models/SourceWithFade';

import type { resolveClipsWithComping } from '#/modules/Arrangement/useCases';

export type ResolvedAudioPart = ReturnType<typeof resolveClipsWithComping>[number];
export type PartProgramme = ReturnType<typeof partProgramme>;

/** The resolved part an emitted source plays, its timeline span, and the dedup key its pass took. */
export type ScheduledPartTag = {
    trackId: string;
    clipId: string;
    partKey: string;
    scheduledKey: string;
    programme: PartProgramme;
};

export type ScheduledPartSource = SourceWithFade & { scheduledPart?: ScheduledPartTag };

function playableAudioBufferId(part: ResolvedAudioPart): string | null {
    if (part.muted || part.type !== 'audio' || !part.audioBufferId) {
        return null;
    }
    return part.audioBufferId;
}

function partProgrammeSource(part: ResolvedAudioPart) {
    return [
        part.startBeat,
        part.endBeat,
        part.audioOffsetSeconds,
        part.audioOffsetBeats,
        part.audioUnwrappedOffsetSeconds,
        part.audioLoopStartSeconds,
        part.audioLoopPassEntrySeconds,
        part.audioLoopPassOriginBeat,
        part.loopEnabled,
        part.loopLength,
        part.loopOriginBeat,
        part.stretchMode,
        part.stretchRatio,
        part.gain,
        part.fadeInBeats,
        part.fadeOutBeats,
        part.skipMicroFadeIn,
        part.skipMicroFadeOut,
        part.fadeInStartGain,
        part.fadeInEndGain,
        part.fadeOutStartGain,
        part.fadeOutEndGain,
    ];
}

function partProgramme(part: ResolvedAudioPart) {
    const envelope = gainEnvelopeStore.value?.envelopes[part.id];
    const source = partProgrammeSource(part);
    if (!envelope) {
        return { source, envelope: null };
    }
    return {
        source,
        envelope: {
            enabled: envelope.enabled,
            points: envelope.points.map((point): [number, number] => [point.beatOffset, point.gainDb]),
        },
    };
}

function serializePartProgrammeKey(programme: ReturnType<typeof partProgramme>): string {
    const sourceKey = programme.source.map((value) => (value === undefined ? '' : String(value))).join('|');
    const envelopeKey = programme.envelope
        ? `${programme.envelope.enabled ? '1' : '0'}:${programme.envelope.points
              .map(([beatOffset, gainDb]) => `${beatOffset},${gainDb}`)
              .join(';')}`
        : 'none';
    return `${sourceKey}~${envelopeKey}`;
}

/**
 * A part's scheduling identity: its clip, its region, the media it reads
 * there, and every emission programme field (`partProgramme`, covering timing,
 * loop, stretch, gain, fades, and gain envelope). Dedup keys derived from this
 * key survive after an earlier source or loop iteration ends, so any edit to
 * those fields must produce a distinct key rather than colliding with a retired
 * dedup entry.
 */
function audioPartKey(
    part: ResolvedAudioPart,
    bufferId: string,
    programme: ReturnType<typeof partProgramme> = partProgramme(part)
): string {
    const entry =
        part.audioOffsetSeconds !== undefined ? `s${part.audioOffsetSeconds}` : `b${part.audioOffsetBeats ?? 0}`;
    return `${part.id}:${part.regionStartBeat}:${part.regionEndBeat}:${bufferId}:${entry}:${serializePartProgrammeKey(programme)}`;
}

function resolvesSamePart(parts: readonly ResolvedAudioPart[], tag: ScheduledPartTag): boolean {
    return parts.some((part) => {
        if (part.id !== tag.clipId) {
            return false;
        }
        const bufferId = playableAudioBufferId(part);
        if (bufferId === null) {
            return false;
        }
        const programme = partProgramme(part);
        return audioPartKey(part, bufferId, programme) === tag.partKey && valuesEqual(programme, tag.programme);
    });
}

export const scheduledAudioPartIdentity = {
    playableAudioBufferId,
    partProgrammeSource,
    partProgramme,
    serializePartProgrammeKey,
    audioPartKey,
    resolvesSamePart,
};
