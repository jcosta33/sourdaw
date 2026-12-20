import { type Track } from '#/modules/Arrangement/stores';

import { captureLiveLatencyInput } from './captureLiveLatencyInput';
import { captureOfflineSubgraphInput, type OfflineSubgraphSource } from './captureOfflineSubgraphInput';
import { resolveOfflineDeviceLatency } from './resolveOfflineDeviceLatency';

/**
 * A subgraph render's captured input, with the latency every figure it reads
 * comes from resolved at the render's rate. Without a supplied source the
 * render captures nothing up front and plans from the live session's latency,
 * resolved the same way.
 */
export async function captureSubgraphRenderInput({
    source,
    renderTracks,
    sampleRate,
}: {
    source: OfflineSubgraphSource | undefined;
    renderTracks: readonly Track[];
    sampleRate: number;
}) {
    const capturedInput = source === undefined ? null : captureOfflineSubgraphInput({ source, renderTracks });
    const latency = await resolveOfflineDeviceLatency(
        capturedInput?.scheduling.latency ?? captureLiveLatencyInput(),
        sampleRate
    );
    const captured = capturedInput && { ...capturedInput, scheduling: { ...capturedInput.scheduling, latency } };
    return { captured, latency };
}
