import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../workspaceEventBus';

export const onDialogOpenDiagnosticReport = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function onDialogOpenDiagnosticReport(handler: () => void): () => void {
            return eventBus.on('dialog.openDiagnosticReport', handler);
        }
);
