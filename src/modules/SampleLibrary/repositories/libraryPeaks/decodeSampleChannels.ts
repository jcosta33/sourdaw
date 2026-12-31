import { readBufferChannels } from '#/utils/sampleOutline';

const DECODE_SAMPLE_RATE = 44_100;

/** An offline context decodes off the main thread and leaves the live audio context alone. */
export async function decodeSampleChannels(file: File): Promise<Float32Array<ArrayBuffer>[]> {
    const bytes = await file.arrayBuffer();
    const context = new OfflineAudioContext(1, 1, DECODE_SAMPLE_RATE);
    return readBufferChannels(await context.decodeAudioData(bytes));
}
