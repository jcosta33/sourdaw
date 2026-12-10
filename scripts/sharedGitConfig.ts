// Git config writes share one lock across worktrees. Retry only Git's contention error.
const CONFIG_LOCK_CONTENDED = 'could not lock config file';
const CONFIG_LOCK_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600, 3200];

function waitMilliseconds(milliseconds: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export function sharedConfigWriteEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    return { ...env, LC_ALL: 'C' };
}

export function runSharedConfigWrite(write: () => void, wait: (milliseconds: number) => void = waitMilliseconds): void {
    for (const delay of CONFIG_LOCK_RETRY_DELAYS_MS) {
        try {
            write();
            return;
        } catch (error) {
            if (
                !(error instanceof Error) ||
                !(error.message.includes(CONFIG_LOCK_CONTENDED) && error.message.includes('File exists'))
            ) {
                throw error;
            }
            wait(delay);
        }
    }
    write();
}

export function enableSharedWorktreeConfig(
    readExtension: () => string | undefined,
    writeExtension: () => void,
    wait?: (milliseconds: number) => void
): void {
    if (readExtension() === 'true') {
        return;
    }
    runSharedConfigWrite(writeExtension, wait);
}
