import { logger } from '#/infra/logger/appLogger';
import { ensureCachedAudioBuffersDurable } from '#/modules/AudioEngine/useCases';

/** Confirm a cached recording buffer is durably stored in the project before deleting its temp file. */
export async function verifyPartialBufferDurable(bufferId: string, contextLabel: string): Promise<boolean> {
    let receipt: Awaited<ReturnType<typeof ensureCachedAudioBuffersDurable>> | undefined;
    try {
        receipt = await ensureCachedAudioBuffersDurable([bufferId]);
        if (receipt?.status !== 'durable') {
            return false;
        }
        return receipt.isCurrent();
    } catch (error: unknown) {
        logger.error(new Error(`${contextLabel} durability check failed`, { cause: error }));
        return false;
    } finally {
        if (receipt?.status === 'durable') {
            receipt.release();
        }
    }
}
