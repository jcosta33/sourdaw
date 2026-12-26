import { captureAudioSourceState } from '#/utils/audioSourceTime';
import { PARTIAL_FADE_ENDPOINT_KEYS } from '#/utils/clipFadeEnvelope';
import { loopingMidiLengthEntry } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { isExactClipSnapshot as isClipSnapshot } from '../../stores/isExactClipSnapshot';

const MIDI_SPLIT_REWRITTEN_FIELDS = new Set<string>(['name', 'endBeat', 'fadeOutBeats']);
const AUDIO_SPLIT_REWRITTEN_FIELDS = new Set<string>([
    'name',
    'endBeat',
    'fadeInBeats',
    'fadeOutBeats',
    ...PARTIAL_FADE_ENDPOINT_KEYS,
]);

function preservedSplitFields(clip: Record<string, unknown>, isAudio: boolean): Record<string, unknown> {
    const excluded = isAudio ? AUDIO_SPLIT_REWRITTEN_FIELDS : MIDI_SPLIT_REWRITTEN_FIELDS;
    return Object.fromEntries(Object.entries(clip).filter(([key]) => !excluded.has(key)));
}

function isValidAudioSplitSource(
    original: Record<string, unknown>,
    split: Record<string, unknown>
): original is Record<string, unknown> & { trackId: string; leftClip: Record<string, unknown> } {
    return (
        original.rightClip === null &&
        split.rightClip !== null &&
        typeof original.trackId === 'string' &&
        isRecord(original.leftClip) &&
        typeof original.leftClip.id === 'string' &&
        isClipSnapshot(original.leftClip, original.leftClip.id, original.trackId) &&
        original.leftClip.type === 'audio' &&
        isRecord(split.leftClip)
    );
}

function splitAudioSourceFieldsMatch(
    original: Record<string, unknown>,
    split: Record<string, unknown>,
    tempo: number
): boolean {
    if (!isValidAudioSplitSource(original, split) || !isRecord(split.leftClip)) {
        return false;
    }
    const clip = original.leftClip;
    if (typeof clip.id !== 'string' || !isClipSnapshot(clip, clip.id, original.trackId)) {
        return false;
    }
    const loop = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const source = captureAudioSourceState(clip, loop.loopLengthBeats, tempo);
    if (!source) {
        return false;
    }
    const promoted = {
        ...clip,
        ...source,
    };
    if (clip.loopEnabled) {
        promoted.loopLength = loop.loopLengthBeats;
        promoted.loopOriginBeat = clip.loopOriginBeat ?? clip.startBeat;
    }
    return valuesEqual(preservedSplitFields(promoted, true), preservedSplitFields(split.leftClip, true));
}

/**
 * A looping MIDI split writes the loop length the source played onto the
 * left fragment (`loopingMidiLengthEntry`), so a source that stored none
 * leaves a left carrying the derived length. Every other preserved field
 * stays exact; a non-looping or audio source derives no entry.
 */
function splitLeftMidiLoopLengthMatches(
    expected: Record<string, unknown>,
    replacement: Record<string, unknown>
): boolean {
    const whole = expected.rightClip === null ? expected : replacement;
    const split = expected.rightClip === null ? replacement : expected;
    if (
        split.rightClip === null ||
        typeof whole.trackId !== 'string' ||
        !isRecord(whole.leftClip) ||
        typeof whole.leftClip.id !== 'string' ||
        !isClipSnapshot(whole.leftClip, whole.leftClip.id, whole.trackId) ||
        !isRecord(split.leftClip)
    ) {
        return false;
    }
    const isAudio = whole.leftClip.type === 'audio';
    const derived = { ...whole.leftClip, ...loopingMidiLengthEntry(whole.leftClip) };
    return valuesEqual(preservedSplitFields(derived, isAudio), preservedSplitFields(split.leftClip, isAudio));
}

function historicalLeftMatches(
    expected: Record<string, unknown>,
    replacement: Record<string, unknown>,
    left: Record<string, unknown>,
    otherLeft: Record<string, unknown>
): boolean {
    const isAudio = left.type === 'audio' && otherLeft.type === 'audio';
    return (
        valuesEqual(preservedSplitFields(left, isAudio), preservedSplitFields(otherLeft, isAudio)) ||
        splitLeftMidiLoopLengthMatches(expected, replacement)
    );
}

/** Whether a split capture's two snapshots hold the same left source, up to what the split itself writes. */
export function splitLeftSourceMatches(
    expected: Record<string, unknown>,
    replacement: Record<string, unknown>
): boolean {
    const left = expected.leftClip;
    const otherLeft = replacement.leftClip;
    if (!isRecord(left) || !isRecord(otherLeft)) {
        return false;
    }
    // Historical splits changed only these fields; a looping MIDI split also
    // writes its derived loop length. New audio captures prove their
    // additional source promotion against the stored old governing tempo.
    if (expected.audioSourceTempoAtStart === undefined && replacement.audioSourceTempoAtStart === undefined) {
        return historicalLeftMatches(expected, replacement, left, otherLeft);
    }
    const tempo = expected.audioSourceTempoAtStart;
    if (
        typeof tempo !== 'number' ||
        !Number.isFinite(tempo) ||
        tempo <= 0 ||
        tempo !== replacement.audioSourceTempoAtStart
    ) {
        return false;
    }
    const original = expected.rightClip === null ? expected : replacement;
    const split = expected.rightClip === null ? replacement : expected;
    return splitAudioSourceFieldsMatch(original, split, tempo);
}
