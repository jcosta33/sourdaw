export type PreJoinBackupCaptureResult =
    | { status: 'captured'; backupId: string; capturedAt: number }
    | { status: 'unavailable'; reason: string }
    | { status: 'unconfigured' };

export type PreJoinBackupOpenResult =
    | { status: 'committed'; projectId: string; projectName: string; createdAt: number }
    | { status: 'unverified' | 'cancelled' | 'aborted' | 'failed' };

type PreJoinBackupPort = {
    capturePreJoinBackup: () => Promise<PreJoinBackupCaptureResult>;
    openPreJoinBackupAsCopy: (input: { backupId: string; copyLabel: string }) => Promise<PreJoinBackupOpenResult>;
    releasePreJoinBackupPin: (backupId: string) => void;
};

let provider: PreJoinBackupPort | null = null;

export function configurePreJoinBackupPort(nextProvider: PreJoinBackupPort | null): void {
    provider = nextProvider;
}

export const preJoinBackup: PreJoinBackupPort = {
    capturePreJoinBackup() {
        if (provider === null) {
            return Promise.resolve({ status: 'unconfigured' });
        }
        return provider.capturePreJoinBackup();
    },
    openPreJoinBackupAsCopy(input) {
        if (provider === null) {
            throw new Error(
                'preJoinBackup.openPreJoinBackupAsCopy: no provider is registered; call configurePreJoinBackupPort() from registerCorePorts() in src/app/bootstrap.ts'
            );
        }
        return provider.openPreJoinBackupAsCopy(input);
    },
    releasePreJoinBackupPin(backupId) {
        provider?.releasePreJoinBackupPin(backupId);
    },
};
