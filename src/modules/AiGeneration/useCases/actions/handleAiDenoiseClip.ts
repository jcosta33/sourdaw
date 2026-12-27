import { isAppError } from '#/infra/errors/isAppError';
import { trackStore, type Clip, type Track } from '#/modules/Arrangement/stores';
import { cacheAudioBuffer, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { createAiGenerationError } from '../../errors/AiGenerationError';
import { denoiseAudio } from '../nativeAiBridge/denoiseAudio';

import { addTask } from './addTask';
import { updateTask } from './updateTask';

// The browser-fallback expander below is mirrored sample-for-sample by the
// native implementation in crates/sourdaw-native/src/commands/ai_audio.rs:
// the same Denoise action must render the same audio in every runtime.
// Change the two in lockstep. The curve, its invariants, and the pinned
// depth/THD numbers are documented there.
const EXPANSION_EXPONENT_SCALE = 5;
const ENVELOPE_ATTACK_SECONDS = 0.002;
const ENVELOPE_RELEASE_SECONDS = 0.1;

function concatenateChannels(buffer: AudioBuffer): Float32Array {
    const samples = new Float32Array(buffer.length * buffer.numberOfChannels);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        samples.set(buffer.getChannelData(channel), channel * buffer.length);
    }
    return samples;
}

function createPlanarAudioBuffer(samples: Float32Array, channels: number, frames: number, sampleRate: number) {
    if (samples.length !== channels * frames) {
        throw createAiGenerationError('Denoise returned an invalid channel layout');
    }

    const buffer = new AudioBuffer({ numberOfChannels: channels, length: frames, sampleRate });
    for (let channel = 0; channel < channels; channel++) {
        const channelStart = channel * frames;
        buffer.getChannelData(channel).set(samples.subarray(channelStart, channelStart + frames));
    }
    return buffer;
}

function estimateNoisePower(buffer: AudioBuffer): number {
    const hop = 1024;
    const noiseFrames = Math.min(Math.floor((buffer.sampleRate * 0.5) / hop) * hop, buffer.length);
    let noisePower = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const samples = buffer.getChannelData(channel);
        for (let frame = 0; frame < noiseFrames; frame++) {
            noisePower += samples[frame]! * samples[frame]!;
        }
    }
    return noisePower / Math.max(noiseFrames * buffer.numberOfChannels, 1);
}

function expandChannel(samples: Float32Array, threshold: number, strength: number, sampleRate: number) {
    const output = new Float32Array(samples);
    if (strength === 0) {
        return output;
    }

    const exponent = strength * EXPANSION_EXPONENT_SCALE;
    const attack = Math.exp(-1 / (ENVELOPE_ATTACK_SECONDS * sampleRate));
    const release = Math.exp(-1 / (ENVELOPE_RELEASE_SECONDS * sampleRate));
    // Gain is keyed by a smoothed level, not the instantaneous sample, so
    // sub-threshold material is attenuated rather than waveshaped.
    let envelope = 0;
    for (let frame = 0; frame < output.length; frame++) {
        const abs = Math.abs(output[frame]!);
        const coefficient = abs > envelope ? attack : release;
        envelope = abs + coefficient * (envelope - abs);
        // False when the threshold is 0 (digitally silent analysis window),
        // so silence passes through.
        if (envelope < threshold) {
            output[frame] = output[frame]! * (envelope / threshold) ** exponent;
        }
    }
    return output;
}

function findClipAndTrack(clipId: string): { clip: Clip; track: Track } | null {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return { clip, track };
        }
    }
    return null;
}

function resolveDenoiseSourceBufferId(clip: Clip): string | undefined {
    const hasDenoisePair =
        typeof clip.originalAudioBufferId === 'string' &&
        clip.originalAudioBufferId.length > 0 &&
        typeof clip.denoisedAudioBufferId === 'string' &&
        clip.denoisedAudioBufferId.length > 0 &&
        (clip.audioBufferId === clip.originalAudioBufferId || clip.audioBufferId === clip.denoisedAudioBufferId);
    return hasDenoisePair ? clip.originalAudioBufferId : clip.audioBufferId;
}

async function renderDenoisedBuffer(
    buffer: AudioBuffer,
    strength: number
): Promise<{ outBuffer: AudioBuffer; outNoiseFloor: number }> {
    if (isDesktopRuntime()) {
        const samples = concatenateChannels(buffer);
        const res = await denoiseAudio(samples, buffer.sampleRate, buffer.numberOfChannels, strength);
        return {
            outNoiseFloor: res.noise_floor_db,
            outBuffer: createPlanarAudioBuffer(res.samples, buffer.numberOfChannels, buffer.length, buffer.sampleRate),
        };
    }

    const noisePower = estimateNoisePower(buffer);
    const outNoiseFloor = 10 * Math.log10(Math.max(noisePower, 1e-12));
    const clampedStrength = Math.min(Math.max(strength, 0), 1);
    const threshold = Math.sqrt(noisePower * (1 + clampedStrength * 3));
    const output = new Float32Array(buffer.length * buffer.numberOfChannels);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const expanded = expandChannel(buffer.getChannelData(channel), threshold, clampedStrength, buffer.sampleRate);
        output.set(expanded, channel * buffer.length);
    }

    return {
        outNoiseFloor,
        outBuffer: createPlanarAudioBuffer(output, buffer.numberOfChannels, buffer.length, buffer.sampleRate),
    };
}

function readErrorMessage(error: unknown): string {
    if (isAppError(error) || error instanceof Error) {
        return error.message;
    }
    return 'Denoise failed';
}

type CapturedClipAudio = {
    audioBufferId: string;
    originalAudioBufferId: string | undefined;
    denoisedAudioBufferId: string | undefined;
};

function assertClipEligibleForDenoise(clipId: string): { clip: Clip; track: Track; audioBufferId: string } {
    const found = findClipAndTrack(clipId);
    if (!found) {
        throw createAiGenerationError(`Clip "${clipId}" not found`);
    }
    const { clip, track } = found;
    if (clip.type !== 'audio' || !clip.audioBufferId) {
        throw createAiGenerationError('Audio buffer not found for clip');
    }
    if (clip.locked) {
        throw createAiGenerationError(`Clip "${clip.name}" is locked`);
    }
    if (track.frozen) {
        throw createAiGenerationError(`Track "${track.name}" is frozen`);
    }
    return { clip, track, audioBufferId: clip.audioBufferId };
}

function assertClipFreshForDenoise(
    clipId: string,
    captured: CapturedClipAudio,
    capturedProjectIdentity: ReturnType<typeof captureProjectIdentity>
): void {
    if (captureProjectIdentity() !== capturedProjectIdentity) {
        throw createAiGenerationError('Project changed while denoising clip');
    }
    const { clip } = assertClipEligibleForDenoise(clipId);
    if (
        clip.audioBufferId !== captured.audioBufferId ||
        clip.originalAudioBufferId !== captured.originalAudioBufferId ||
        clip.denoisedAudioBufferId !== captured.denoisedAudioBufferId
    ) {
        throw createAiGenerationError(`Clip "${clip.name}" audio source changed while denoising`);
    }
}

function buildDenoiseActionPayload(
    clipId: string,
    sourceBufferId: string,
    denoisedBufferId: string,
    captured: CapturedClipAudio
) {
    const payload: {
        clipId: string;
        audioBufferId: string;
        originalAudioBufferId: string;
        denoisedAudioBufferId: string;
        expectedAudioBufferId: string;
        expectedOriginalAudioBufferId?: string;
        expectedDenoisedAudioBufferId?: string;
    } = {
        clipId,
        audioBufferId: denoisedBufferId,
        originalAudioBufferId: sourceBufferId,
        denoisedAudioBufferId: denoisedBufferId,
        expectedAudioBufferId: captured.audioBufferId,
    };
    if (captured.originalAudioBufferId !== undefined) {
        payload.expectedOriginalAudioBufferId = captured.originalAudioBufferId;
    }
    if (captured.denoisedAudioBufferId !== undefined) {
        payload.expectedDenoisedAudioBufferId = captured.denoisedAudioBufferId;
    }
    return payload;
}

export async function handleAiDenoiseClip(clipId: string, strength: number = 0.7) {
    const taskId = addTask({ type: 'denoise', status: 'processing' });
    try {
        const start = performance.now();
        const { clip, audioBufferId } = assertClipEligibleForDenoise(clipId);

        const capturedProjectIdentity = captureProjectIdentity();
        const captured: CapturedClipAudio = {
            audioBufferId,
            originalAudioBufferId: clip.originalAudioBufferId,
            denoisedAudioBufferId: clip.denoisedAudioBufferId,
        };
        const sourceBufferId = resolveDenoiseSourceBufferId(clip);
        if (!sourceBufferId) {
            throw createAiGenerationError('Audio buffer not found for clip');
        }

        const buffer = getCachedAudioBuffer({ bufferId: sourceBufferId });
        if (!buffer) {
            throw createAiGenerationError('Audio buffer not found for clip');
        }
        const denoisedBufferId = `${sourceBufferId}-denoised-${crypto.randomUUID()}`;
        const { outBuffer, outNoiseFloor } = await renderDenoisedBuffer(buffer, strength);
        assertClipFreshForDenoise(clipId, captured, capturedProjectIdentity);
        cacheAudioBuffer({ buffer: outBuffer, bufferId: denoisedBufferId });

        await executeAppAction({
            type: 'setClipDenoiseAudio',
            payload: buildDenoiseActionPayload(clip.id, sourceBufferId, denoisedBufferId, captured),
        });

        updateTask(taskId, {
            status: 'success',
            data: { clipId, noiseFloorDb: outNoiseFloor },
            durationMs: Math.round(performance.now() - start),
        });
    } catch (error: unknown) {
        updateTask(taskId, {
            status: 'error',
            data: { clipId, strength },
            error: readErrorMessage(error),
        });
        throw error;
    }
}
