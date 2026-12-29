export type TrimPreRollHeadResult =
    | { kind: 'unchanged'; buffer: AudioBuffer; trimmedSeconds: 0 }
    | { kind: 'trimmed'; buffer: AudioBuffer; trimmedSeconds: number }
    | { kind: 'empty' };

/**
 * Drop the leading `trimSeconds` of a captured buffer so a wrapped pre-roll
 * take starts at the record point with zero pre-roll audio left in the file.
 *
 * Uses `Math.ceil(trimSeconds * sampleRate - 1e-6)` so sub-sample remainders
 * never leak a partial pre-roll frame while floating-point drift just above an
 * integer boundary (such as `1e-12 s` at 48–192 kHz) never drops an extra
 * recorded frame.
 */
export function trimPreRollHead(
    buffer: AudioBuffer,
    trimSeconds: number,
    audioContext: Pick<AudioContext, 'createBuffer'>
): TrimPreRollHeadResult {
    if (!Number.isFinite(trimSeconds) || trimSeconds <= 0) {
        return { kind: 'unchanged', buffer, trimmedSeconds: 0 };
    }

    const trimFrames = Math.ceil(trimSeconds * buffer.sampleRate - 1e-6);
    if (trimFrames <= 0) {
        return { kind: 'unchanged', buffer, trimmedSeconds: 0 };
    }

    if (trimFrames >= buffer.length) {
        return { kind: 'empty' };
    }

    const trimmed = audioContext.createBuffer(buffer.numberOfChannels, buffer.length - trimFrames, buffer.sampleRate);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        trimmed.getChannelData(channel).set(buffer.getChannelData(channel).subarray(trimFrames));
    }

    return { kind: 'trimmed', buffer: trimmed, trimmedSeconds: trimFrames / buffer.sampleRate };
}
