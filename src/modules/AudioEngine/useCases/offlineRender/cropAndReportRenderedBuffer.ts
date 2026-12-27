import { cropHistoryFromRenderedBuffer } from './cropHistoryFromRenderedBuffer';
import { inspectRenderedPreEdge, type RenderedEdgeInfo } from './hasPreEdgeSoundInBuffer';

/** Reports pre-edge sound info (when requested) and crops warmup/latency history from the buffer. */
export function cropAndReportRenderedBuffer(input: {
    buffer: AudioBuffer;
    cropPrintedLatency: boolean | undefined;
    historyFrameCount: number;
    shiftFrames: number;
    outputFrameCount: number;
    onRenderedEdge: ((edge: RenderedEdgeInfo) => void) | undefined;
}): AudioBuffer {
    const historyFrameCount =
        input.cropPrintedLatency === true ? input.historyFrameCount + input.shiftFrames : input.historyFrameCount;
    const outputFrameCount =
        input.cropPrintedLatency === true ? input.outputFrameCount : input.outputFrameCount + input.shiftFrames;
    input.onRenderedEdge?.(inspectRenderedPreEdge(input.buffer, historyFrameCount));
    return cropHistoryFromRenderedBuffer({
        buffer: input.buffer,
        historyFrameCount,
        outputFrameCount,
    });
}
