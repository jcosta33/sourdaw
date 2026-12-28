import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type createNativeOfflineGraphBackend } from '../../repositories/nativeGraph/createNativeOfflineGraphBackend';

import { checkCancel, type CheckCancelOptions } from './checkCancel';

export async function applyNativeOfflineBatches(
    backend: ReturnType<typeof createNativeOfflineGraphBackend>,
    batches: readonly { commands: readonly AudioGraphCommand[]; attempt: string }[],
    abortSignal?: AbortSignal,
    cancelOptions?: CheckCancelOptions
): Promise<Readonly<{ outcome: 'declined'; reason: string }> | null> {
    for (const { commands, attempt } of batches) {
        checkCancel(abortSignal, cancelOptions);
        if (commands.length === 0) {
            continue;
        }
        const result = await backend.apply({ schemaVersion: 1, commands });
        if (result.application !== 'applied') {
            const reason = result.acceptance === 'rejected' ? result.reason : result.application;
            return { outcome: 'declined', reason: `the native engine refused to ${attempt}: ${reason}` };
        }
    }
    return null;
}
