import { type HandlerExecutionResult } from '#/utils/handlerContract';

import { applySoloLogic } from '../../useCases/toggleTrackState/applySoloLogic';

export function isValidSidechainTap(tap: unknown): tap is 'pre-fader' | 'post-fader' {
    return tap === 'pre-fader' || tap === 'post-fader';
}

function chainSoloReconciliation(callback: (() => void | Promise<void>) | undefined): () => void | Promise<void> {
    return () => {
        const pending = callback?.();
        if (pending && typeof (pending as Promise<void>).then === 'function') {
            return (pending as Promise<void>).then(() => applySoloLogic());
        }
        applySoloLogic();
    };
}

export function withSidechainSoloReconciliation(result: HandlerExecutionResult): HandlerExecutionResult {
    if (result.status !== 'written') {
        return result;
    }
    return {
        ...result,
        afterCommit: chainSoloReconciliation(result.afterCommit),
        afterAmbiguousCommit: chainSoloReconciliation(result.afterAmbiguousCommit),
    };
}
