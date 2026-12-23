import { cacheAudioBuffer, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { clearClipPitchAnalysis } from '#/modules/Knead/useCases';
import { readTempoAtBeat } from '#/modules/Transport/stores';
import { type PartialClipFadeEndpoints } from '#/utils/clipFadeEnvelope';
import { restampLoopOriginEntry } from '#/utils/clipLoopOrigin';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { getTrackState } from '../../repositories/track/getTrackState';
import { updateClip } from '../../repositories/track/updateClip';
import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';
import { liveTempoTimeline } from '../liveTempoTimeline';

import { findReversedBufferIdRefusal } from './findReversedBufferIdRefusal';
import { reversedClipAudioOffsetBeats } from './reversedClipAudioOffsetBeats';
import { reversedClipAudioSource } from './reversedClipAudioSource';
import { reversedClipConsumedLengthBeats } from './reversedClipConsumedLengthBeats';

function swapPartialFadeEndpoints(source: PartialClipFadeEndpoints, target: PartialClipFadeEndpoints): void {
    delete target.fadeInStartGain;
    delete target.fadeInEndGain;
    delete target.fadeOutStartGain;
    delete target.fadeOutEndGain;
    if (source.fadeOutEndGain !== undefined) {
        target.fadeInStartGain = source.fadeOutEndGain;
    }
    if (source.fadeOutStartGain !== undefined) {
        target.fadeInEndGain = source.fadeOutStartGain;
    }
    if (source.fadeInEndGain !== undefined) {
        target.fadeOutStartGain = source.fadeInEndGain;
    }
    if (source.fadeInStartGain !== undefined) {
        target.fadeOutEndGain = source.fadeInStartGain;
    }
}

function createReversedAudioBuffer(buffer: AudioBuffer): AudioBuffer {
    const reversed = new AudioBuffer({
        numberOfChannels: buffer.numberOfChannels,
        length: buffer.length,
        sampleRate: buffer.sampleRate,
    });
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel);
        const destination = reversed.getChannelData(channel);
        for (let index = 0; index < source.length; index++) {
            destination[index] = source[source.length - 1 - index]!;
        }
    }
    return reversed;
}

/**
 * `reversedBufferId` is resolved by the command layer before dispatch rather than minted
 * here, so the handler's `describe()` can name the buffer this run will produce and guard
 * its inverse on it. A caller outside the command path may omit it.
 */
export function reverseClip(clipId: string, reversedBufferId?: string): boolean {
    const target = resolveEligibleClipWriteTarget({ clipId });
    if (target.status !== 'eligible' || !('clipId' in target)) {
        return false;
    }

    const state = getTrackState();
    if (!state) {
        return false;
    }

    const track = state.tracks.find((candidate) => candidate.id === target.trackId);
    const clip = track?.clips.find((candidate) => candidate.id === target.clipId);
    if (!clip || clip.type !== 'audio' || !clip.audioBufferId) {
        return false;
    }
    if (findReversedBufferIdRefusal(reversedBufferId, state) !== null) {
        return false;
    }

    const buffer = getCachedAudioBuffer({ bufferId: clip.audioBufferId });
    if (!buffer) {
        return false;
    }
    const audioSource = reversedClipAudioSource(
        clip,
        buffer.length / buffer.sampleRate,
        liveTempoTimeline.secondsAtBeat,
        readTempoAtBeat({ beat: clip.startBeat })
    );
    if (audioSource === null) {
        if (clip.loopEnabled) {
            notifyUser('Bounce this looped clip to audio before reversing.', 'warning');
        }
        return false;
    }

    const reversed = createReversedAudioBuffer(buffer);

    const newId = reversedBufferId ?? `reversed-${clip.audioBufferId}-${Date.now()}`;
    const clipTempo = readTempoAtBeat({ beat: clip.startBeat });
    const didWrite = updateClip(target.clipId, (candidate) => {
        cacheAudioBuffer({ buffer: reversed, bufferId: newId });
        const remappedAudioOffsetBeats = reversedClipAudioOffsetBeats({
            audioOffsetBeats: candidate.audioOffsetBeats ?? 0,
            clipLengthBeats: reversedClipConsumedLengthBeats(candidate, clipTempo, liveTempoTimeline.secondsAtBeat),
            bufferLength: buffer.length,
            sampleRate: buffer.sampleRate,
            tempo: clipTempo,
            stretchMode: candidate.stretchMode,
            stretchRatio: candidate.stretchRatio,
        });
        const reversedClip = {
            ...candidate,
            audioBufferId: newId,
            name: `${candidate.name} (reversed)`,
            // The audio now plays back-to-front, so the fades trade places: the
            // fade-in drawn at the head is a fade-out over the reversed tail.
            fadeInBeats: candidate.fadeOutBeats,
            fadeOutBeats: candidate.fadeInBeats,
            // The reversed buffer is a fresh media basis — a new buffer holding
            // the mirrored whole source — and the remapped offset above names
            // its window head: `S − offset − consumed`, the head of the
            // mirrored visible window. The audio-fragment carry law keeps an
            // anchor only while the offset advances with the head by the same
            // delta the advance grows by, so the region readers recover,
            // `audioOffsetBeats − (startBeat − loopOriginBeat)`, survives the
            // move; reverse breaks that premise — the offset remaps instead of
            // advancing — and a carried anchor mixes the old basis's advance
            // into the new one, shifting the recovered region to
            // `S − offset − consumed − advance` and reading mirrored material
            // the loop never covered (#5198: region [2,6) where the mirrored
            // window opens at 3). The MIDI-fragment law therefore applies: the
            // anchor that reads the fresh basis correctly is the clip's own
            // start — advance zero, the loop window opening at the mirrored
            // head. Restamp rather than clear: the reads are identical today,
            // but a restamped anchor keeps later trims of the reversed clip
            // lawful — the window still opens at the head — where a cleared
            // anchor silently reverts those trims to the pre-anchor slide.
            // Key absent for an unanchored source, per the entry law.
            //
            // Composition: the offset remap is an involution (`o → S − o − c →
            // o`), so a second reverse restores buffer, fades and offset
            // exactly — but this restamp cannot compose to identity. It is
            // forced (advance must be zero for the loop window to open at the
            // mirrored head) and it is not injective in the anchor: pre-states
            // differing only in the anchor share one offset, so both map to
            // the same mirrored state and the pre-reverse advance is
            // unrecoverable from the mirrored clip alone. A direct second
            // reverse therefore re-restamps at the start and collapses a
            // nonzero advance to zero; the inverse payloads carry the
            // pre-reverse anchor (`handleReverseClip`), so undo/redo
            // round-trips it exactly and recovers the original read.
            ...restampLoopOriginEntry(candidate, candidate.startBeat),
            ...audioSource,
        };
        delete reversedClip.skipMicroFadeIn;
        delete reversedClip.skipMicroFadeOut;
        if (candidate.skipMicroFadeOut) {
            reversedClip.skipMicroFadeIn = true;
        }
        if (candidate.skipMicroFadeIn) {
            reversedClip.skipMicroFadeOut = true;
        }
        swapPartialFadeEndpoints(candidate, reversedClip);
        if (remappedAudioOffsetBeats === undefined) {
            return reversedClip;
        }
        return { ...reversedClip, audioOffsetBeats: remappedAudioOffsetBeats };
    });
    if (!didWrite) {
        return false;
    }

    clearClipPitchAnalysis(target.clipId);
    return true;
}
