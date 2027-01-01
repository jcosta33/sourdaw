/** Copy mono or interleaved stereo float32 PCM into `buffer` starting at `frame`. */
export function copyInterleavedFloat32Pcm(
    buffer: AudioBuffer,
    pcm: ArrayBuffer,
    frame: number,
    channelCount: 1 | 2
): void {
    if (channelCount === 1) {
        buffer.copyToChannel(new Float32Array(pcm), 0, frame);
        return;
    }
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    const interleaved = new DataView(pcm);
    const bytesPerSample = Float32Array.BYTES_PER_ELEMENT;
    const bytesPerFrame = 2 * bytesPerSample;
    const frameCount = Math.floor(interleaved.byteLength / bytesPerFrame);
    for (let index = 0; index < frameCount; index++) {
        const offset = index * bytesPerFrame;
        left[frame + index] = interleaved.getFloat32(offset, true);
        right[frame + index] = interleaved.getFloat32(offset + bytesPerSample, true);
    }
}
