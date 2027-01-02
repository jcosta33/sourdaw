import { type HandlerExecutionResult } from '#/utils/handlerContract';

import { applySoloLogic } from '../../useCases/toggleTrackState/applySoloLogic';

export function isValidSidechainTap(tap: unknown): tap is 'pre-fader' | 'post-fader' {
    return tap === 'pre-fader' || tap === 'post-fader';
}

function chainSoloReconciliation(callback: (() => void | Promise<void>) | undefined): () => void | Promise<void> {
    return () => {
        const pending = callback?.();
        if (pending && typeof pending.then === 'function') {
            return pending.then(() => applySoloLogic());
        }
        applySoloLogic();
        return undefined;
    };
}

export function withSidechainSoloReconciliation(result: HandlerExecutionResult): HandlerExecutionResult {
    if (result.status !== 'written') {
        return result;
    }
    const { afterRuntimeExecution: _ignored, ...rest } = result;
    return {
        ...rest,
        afterCommit: chainSoloReconciliation(result.afterCommit),
        afterAmbiguousCommit: chainSoloReconciliation(result.afterAmbiguousCommit),
        afterRuntimeExecution: undefined,
    };
}
