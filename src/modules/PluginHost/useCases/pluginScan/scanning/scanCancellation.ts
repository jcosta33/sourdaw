export type ScanCancellationToken = {
    readonly isCancelled: () => boolean;
    readonly cancel: () => void;
};

let activeCancellation: ScanCancellationToken | null = null;

export function beginScanCancellation(): ScanCancellationToken {
    let cancelled = false;
    const token: ScanCancellationToken = {
        isCancelled: () => cancelled,
        cancel: () => {
            cancelled = true;
        },
    };
    activeCancellation = token;
    return token;
}

export function endScanCancellation(token: ScanCancellationToken): void {
    if (activeCancellation === token) {
        activeCancellation = null;
    }
}

export function markActiveScanCancelled(): boolean {
    if (activeCancellation === null) {
        return false;
    }
    activeCancellation.cancel();
    return true;
}
