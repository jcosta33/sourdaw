import { inject } from '#/infra/di/inject';

import { WorkspaceEventBus } from '../workspaceEventBus';

export const openDiagnosticReportDialog = inject({ eventBus: WorkspaceEventBus })(
    ({ eventBus }) =>
        function openDiagnosticReportDialog(): void {
            void eventBus.emit('dialog.openDiagnosticReport', undefined);
        }
);
