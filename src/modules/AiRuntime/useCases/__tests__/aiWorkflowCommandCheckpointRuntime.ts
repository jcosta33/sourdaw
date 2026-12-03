import { vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { commandProjectRevisionPort, configureCommandBatchIdempotency } from '#/modules/Command/useCases';
import {
    captureProjectMutationAuthorization,
    captureProjectRevision,
    settledProjectRevisionMatchesLiveIgnoringSaveWrites,
} from '#/modules/CrdtDocument/useCases';

const canExecuteCommandBatch = () => true;
const COMMAND_BATCH_IDEMPOTENCY_STORAGE_KEY = 'sourdaw:command-batch-idempotency:v1';

function installNavigatorLocksStub(): void {
    if (typeof navigator.locks?.request === 'function') {
        return;
    }
    vi.stubGlobal('navigator', {
        ...navigator,
        locks: {
            request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
        },
    });
}

export function configureAiWorkflowCommandCheckpointRuntime(): void {
    // Production shape, from `src/app/bootstrap.ts`. Only a batch executed
    // under the durable idempotency ledger reaches a project checkpoint, and
    // only a configured revision provider can expose that checkpoint's exact
    // revision — which the confirmation path requires before it may report a
    // clean commit. jsdom has no navigator.locks; the durable project
    // checkpoint is written under that lock.
    installNavigatorLocksStub();
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    configureCommandBatchIdempotency({ canExecute: canExecuteCommandBatch });
    commandProjectRevisionPort.configureMutationAuthority({
        revisionProvider: captureProjectRevision,
        captureMutationAuthorization: captureProjectMutationAuthorization,
    });
    commandProjectRevisionPort.setProvider(captureProjectRevision);
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(settledProjectRevisionMatchesLiveIgnoringSaveWrites);
}

export function resetAiWorkflowCommandCheckpointRuntime(): void {
    localStorage.removeItem(COMMAND_BATCH_IDEMPOTENCY_STORAGE_KEY);
}
