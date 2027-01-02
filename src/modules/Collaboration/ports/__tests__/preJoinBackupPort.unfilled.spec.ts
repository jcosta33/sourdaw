import { expect, it } from 'vitest';

import { preJoinBackup } from '../preJoinBackupPort';

// Vitest gives this file a fresh module graph, so the port has not been filled.
it('throws synchronously naming the port and its registrar when no pre-join backup provider is registered', () => {
    expect(() => preJoinBackup.capturePreJoinBackup()).toThrow(
        'preJoinBackup.capturePreJoinBackup: no pre-join backup provider is registered; call configureCollaborationPreJoinBackupPort() from registerCorePorts() in src/app/bootstrap.ts'
    );
    expect(() => preJoinBackup.openPreJoinBackupAsCopy({ backupId: 'b1', copyLabel: 'Before Ada joined' })).toThrow(
        'preJoinBackup.openPreJoinBackupAsCopy: no pre-join backup provider is registered; call configureCollaborationPreJoinBackupPort() from registerCorePorts() in src/app/bootstrap.ts'
    );
    expect(() => preJoinBackup.releasePreJoinBackupPin('b1')).toThrow(
        'preJoinBackup.releasePreJoinBackupPin: no pre-join backup provider is registered; call configureCollaborationPreJoinBackupPort() from registerCorePorts() in src/app/bootstrap.ts'
    );
});
