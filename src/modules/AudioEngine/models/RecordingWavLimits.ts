export const WAV_HEADER_BYTES = 44;
export const MAX_MONO_FLOAT32_RIFF_SAMPLES = Math.floor(
    (0xffff_ffff - (WAV_HEADER_BYTES - 8)) / Float32Array.BYTES_PER_ELEMENT
);
