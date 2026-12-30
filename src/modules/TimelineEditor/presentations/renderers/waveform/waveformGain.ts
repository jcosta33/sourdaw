import { type Clip, type ClipGainEnvelope, sampleGainEnvelopeSeries } from '#/modules/Arrangement/stores';

export function isEnvelopeShaping(envelope: ClipGainEnvelope | undefined): envelope is ClipGainEnvelope {
    return envelope !== undefined && envelope.enabled && envelope.points.length > 0;
}

export function envelopeDbAt(envelope: ClipGainEnvelope, beatOffset: number): number {
    return sampleGainEnvelopeSeries(envelope.points, beatOffset, beatOffset)[0]?.gainDb ?? 0;
}

function rampGain(from: number, to: number, progress: number): number {
    return from + (to - from) * Math.max(0, Math.min(1, progress));
}

function fadeGainAt(clip: Clip, beat: number): number {
    let gain = 1;
    const intoClip = beat - clip.startBeat;
    if (clip.fadeInBeats > 0 && intoClip < clip.fadeInBeats) {
        gain *= rampGain(clip.fadeInStartGain ?? 0, clip.fadeInEndGain ?? 1, intoClip / clip.fadeInBeats);
    }

    const beforeEnd = clip.endBeat - beat;
    if (clip.fadeOutBeats > 0 && beforeEnd < clip.fadeOutBeats) {
        const progress = 1 - beforeEnd / clip.fadeOutBeats;
        gain *= rampGain(clip.fadeOutStartGain ?? 1, clip.fadeOutEndGain ?? 0, progress);
    }
    return gain;
}

/** The linear gain a listener hears at `beat`: clip gain, enabled envelope and fades. */
export function heardGainAt(clip: Clip, envelope: ClipGainEnvelope | undefined, beat: number): number {
    let gain = clip.gain * fadeGainAt(clip, beat);
    if (isEnvelopeShaping(envelope)) {
        gain *= 10 ** (envelopeDbAt(envelope, beat - clip.startBeat) / 20);
    }
    return gain;
}
