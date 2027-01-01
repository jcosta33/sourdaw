import { dirname, isAbsolute, resolve } from 'node:path';

import { artifactStorageRootIfOutsideCheckout, type StorageRootFilesystem } from './resourceGuardDisk.ts';

type CheckpointDiscoveryCommand = (executable: string, args: string[], raw?: boolean) => string | null;
type CheckpointDfTarget = { filesystem: string; mountPoint: string };

function checkpointDfTarget(df: string | null): CheckpointDfTarget | null {
    if (!df) {
        return null;
    }
    const lines = df.split('\n');
    if (df.endsWith('\n')) {
        lines.pop();
    }
    const header = lines[0];
    const rowText = lines[1];
    if (lines.length !== 2 || header === undefined || rowText === undefined) {
        return null;
    }
    if (!/^Filesystem[ \t]+\d+-blocks[ \t]+Used[ \t]+Available[ \t]+Capacity[ \t]+Mounted on$/.test(header)) {
        return null;
    }
    // The capacity column is the final fixed-width field; the mount point may contain spaces.
    const row = rowText.match(/^(\S+)[ \t]+\d+[ \t]+\d+[ \t]+\d+[ \t]+\d+%[ \t]+(.+)$/);
    const filesystem = row?.[1];
    const mountPoint = row?.[2];
    if (!filesystem || !mountPoint || !isAbsolute(mountPoint)) {
        return null;
    }
    return { filesystem, mountPoint };
}

export function checkpointReceiptRoot(
    override: string | undefined,
    home: string,
    command: CheckpointDiscoveryCommand,
    filesystem?: StorageRootFilesystem
): string {
    if (override !== undefined) {
        return override;
    }
    if (process.platform === 'win32') {
        throw new Error('cannot discover the Windows checkout mount; set SOURDAW_CHECKPOINT_DIR explicitly');
    }
    const common = command('git', ['rev-parse', '--git-common-dir']);
    if (!common || common.includes('\n')) {
        throw new Error('cannot discover the primary checkout; set SOURDAW_CHECKPOINT_DIR explicitly');
    }
    const primary = dirname(resolve(common));
    const primaryTarget = checkpointDfTarget(command('df', ['-P', primary], true));
    if (!primaryTarget) {
        throw new Error('cannot discover the primary checkout mount; set SOURDAW_CHECKPOINT_DIR explicitly');
    }
    if (resolve(primaryTarget.mountPoint) === primary) {
        throw new Error('primary checkout is its filesystem mount point; set SOURDAW_CHECKPOINT_DIR explicitly');
    }
    const homeTarget = checkpointDfTarget(command('df', ['-P', home], true));
    if (!homeTarget) {
        throw new Error('cannot discover the home mount; set SOURDAW_CHECKPOINT_DIR explicitly');
    }
    const artifactsRoot =
        resolve(primaryTarget.mountPoint) === resolve(homeTarget.mountPoint) ? home : primaryTarget.mountPoint;
    let storage: string | undefined;
    try {
        storage = artifactStorageRootIfOutsideCheckout(primary, artifactsRoot, 'git-checkpoints', filesystem);
    } catch (error) {
        throw new Error('cannot validate checkpoint artifact placement; set SOURDAW_CHECKPOINT_DIR explicitly', {
            cause: error,
        });
    }
    if (storage === undefined) {
        throw new Error(
            'artifact workspace would land inside the primary checkout; set SOURDAW_CHECKPOINT_DIR explicitly'
        );
    }
    return storage;
}

/** Find mount options only for the exact filesystem and mountpoint reported by df. */
export function checkpointMountOptions(df: string | null, mounts: string | null): string | null {
    const target = checkpointDfTarget(df);
    if (!target || !mounts) {
        return null;
    }
    const prefix = `${target.filesystem} on ${target.mountPoint} (`;
    return mounts.split('\n').find((line) => line.startsWith(prefix)) ?? null;
}
