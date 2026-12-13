import { parseMidiBuffer } from '../engine/parseMidiBuffer';

export type { ReadMidiFileResult } from '../engine/parseMidiBuffer';

export async function readMidiFile(file: File): ReturnType<typeof parseMidiBuffer> {
    return parseMidiBuffer(await file.arrayBuffer());
}
