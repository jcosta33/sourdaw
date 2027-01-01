type PendingRequestEntry<TValue, TMeta> = {
    resolve: (value: TValue) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    meta: TMeta | undefined;
};

export type PendingRequestSettlement<TValue, TMeta> = {
    resolve: (value: TValue) => void;
    reject: (error: Error) => void;
    meta: TMeta | undefined;
};

export type PendingRequestTable<TValue, TMeta = undefined> = {
    wait: (id: number, meta?: TMeta) => Promise<TValue>;
    settle: (id: number) => PendingRequestSettlement<TValue, TMeta> | undefined;
    rejectAll: (error: Error) => void;
};

export function createPendingRequestTable<TValue, TMeta = undefined>({
    timeoutMs,
    timeoutMessage,
}: {
    timeoutMs: number;
    timeoutMessage: (id: number) => string;
}): PendingRequestTable<TValue, TMeta> {
    const entries = new Map<number, PendingRequestEntry<TValue, TMeta>>();

    const settle = (id: number): PendingRequestSettlement<TValue, TMeta> | undefined => {
        const entry = entries.get(id);
        if (!entry) {
            return undefined;
        }
        entries.delete(id);
        clearTimeout(entry.timer);
        return { resolve: entry.resolve, reject: entry.reject, meta: entry.meta };
    };

    const wait = (id: number, meta?: TMeta): Promise<TValue> =>
        new Promise<TValue>((resolve, reject) => {
            const timer = setTimeout(() => {
                const entry = settle(id);
                if (!entry) {
                    return;
                }
                entry.reject(new Error(timeoutMessage(id)));
            }, timeoutMs);
            entries.set(id, { resolve, reject, timer, meta });
        });

    const rejectAll = (error: Error): void => {
        for (const id of [...entries.keys()]) {
            settle(id)?.reject(error);
        }
    };

    return { wait, settle, rejectAll };
}
