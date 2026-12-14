/**
 * Control-block layout of the recorder ring: Int32 words that sit ahead of the
 * PCM floats in one SharedArrayBuffer.
 *
 * The recording worklet writes it, the recording worker and the main-thread
 * readers read it, so every thread must agree on these indices. This file is
 * the only definition; `RecordingRingProtocol` builds the publish and read
 * rules on top of it.
 */
export const RECORDING_RING_SEQUENCE_INDEX = 0;
export const RECORDING_RING_COUNT_LOW_INDEX = 1;
export const RECORDING_RING_COUNT_HIGH_INDEX = 2;
export const RECORDING_RING_SAMPLE_ZERO_FRAME_LOW_INDEX = 3;
export const RECORDING_RING_SAMPLE_ZERO_FRAME_HIGH_INDEX = 4;
export const RECORDING_RING_SAMPLE_ZERO_FRAME_PRESENT_INDEX = 5;
export const RECORDING_RING_CORRECTED_QUANTA_INDEX = 6;
export const RECORDING_RING_CONTROL_INTS = 7;
export const RECORDING_RING_CONTROL_BYTES = RECORDING_RING_CONTROL_INTS * Int32Array.BYTES_PER_ELEMENT;
