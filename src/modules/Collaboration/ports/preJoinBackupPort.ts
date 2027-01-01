export type PreJoinBackupCaptureResult =
    | { status: 'captured'; backupId: string; capturedAt: number }
    | { status: 'unavailable'; reason: string };

export type PreJoinBackupOpenResult =
    | { status: 'committed'; projectId: string; projectName: string; createdAt: number }
    | { status: 'unverified' | 'cancelled' | 'aborted' | 'failed' };

type PreJoinBackupPort = {
    capturePreJoinBackup: () => Promise<PreJoinBackupCaptureResult>;
    openPreJoinBackupAsCopy: (input: { backupId: string; copyLabel: string }) => Promise<PreJoinBackupOpenResult>;
    releasePreJoinBackupPin: (backupId: string) => void;
};

let provider: PreJoinBackupPort | null = null;

function requireProvider(caller: string): PreJoinBackupPort {
    if (provider === null) {
        throw new Error(
            `${caller}: no pre-join backup provider is registered; call configureCollaborationPreJoinBackupPort() from registerCorePorts() in src/app/bootstrap.ts`
        );
    }
    return provider;
}

export function configurePreJoinBackupPort(nextProvider: PreJoinBackupPort): void {
    provider = nextProvider;
}

export const preJoinBackup: PreJoinBackupPort = {
    capturePreJoinBackup() {
        return requireProvider('preJoinBackup.capturePreJoinBackup').capturePreJoinBackup();
    },
    openPreJoinBackupAsCopy(input) {
        return requireProvider('preJoinBackup.openPreJoinBackupAsCopy').openPreJoinBackupAsCopy(input);
    },
    releasePreJoinBackupPin(backupId) {
        requireProvider('preJoinBackup.releasePreJoinBackupPin').releasePreJoinBackupPin(backupId);
    },
};
