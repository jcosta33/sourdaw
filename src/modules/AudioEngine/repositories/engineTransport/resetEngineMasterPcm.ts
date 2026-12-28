import { invokeForBinaryResponse } from '#/utils/desktopBridge';

/**
 * Drain the native engine's SPSC master PCM rings before resuming display reads
 * after pump start or a transport discontinuity. Uses the `reset = true` branch
 * of `engine_master_pcm_chunk`, which answers with an empty byte payload.
 */
export async function resetEngineMasterPcm(): Promise<void> {
    await invokeForBinaryResponse({
        command: 'engine_master_pcm_chunk',
        args: { maxFrames: 1, reset: true },
        maxBytes: 16,
    });
}
