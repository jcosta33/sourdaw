const PRE_EDGE_SILENCE_THRESHOLD = 1e-4;

/** Returns true when either of the two frames immediately before `cropStartFrame` exceeds -80 dB. */
export function hasPreEdgeSoundInBuffer(buffer: AudioBuffer, cropStartFrame: number): boolean {
    if (cropStartFrame <= 0) {
        return false;
    }
    const checkStart = Math.max(0, cropStartFrame - 2);
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let frame = checkStart; frame < cropStartFrame; frame++) {
            if (Math.abs(data[frame] ?? 0) > PRE_EDGE_SILENCE_THRESHOLD) {
                return true;
            }
        }
    }
    return false;
}
