import { inject } from '#/infra/di/inject';

import { resolveLockManager } from './resolveLockManager';

/** Whether a Web Locks manager is available under the current (possibly injected) resolver. */
export const isBranchStateLockAvailable = inject({ resolveLockManager })(
    ({ resolveLockManager }) =>
        function isBranchStateLockAvailable(): boolean {
            return resolveLockManager() !== undefined;
        }
);
