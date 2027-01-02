export type ScanCancellationToken = {
    readonly isCancelled: () => boolean;
    readonly cancel: () => void;
};

let activeCancellation: ScanCancellationToken | null = null;

function begin(): ScanCancellationToken {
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

function end(token: ScanCancellationToken): void {
    if (activeCancellation === token) {
        activeCancellation = null;
    }
}

function markCancelled(): boolean {
    if (activeCancellation === null) {
        return false;
    }
    activeCancellation.cancel();
    return true;
}

export const scanCancellation = {
    begin,
    end,
    markCancelled,
};
