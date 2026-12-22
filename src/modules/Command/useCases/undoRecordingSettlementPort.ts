type UndoRecordingSettlementProvider = () => Promise<void> | undefined;

let registeredProvider: UndoRecordingSettlementProvider | null = null;

function readWaiter(caller: string): UndoRecordingSettlementProvider {
    if (registeredProvider === null) {
        throw new Error(
            `${caller}: no recording settlement waiter is registered; call registerKernelPorts() from #/app/registerKernelPorts (bootstrap does this)`
        );
    }
    return registeredProvider;
}

/**
 * Command may not import Transport directly, so the composition root
 * (`#/app/registerKernelPorts`) registers the recording settlement waiter here.
 */
export const undoRecordingSettlementPort = {
    setProvider(nextProvider: UndoRecordingSettlementProvider): void {
        registeredProvider = nextProvider;
    },
    read(caller: string): UndoRecordingSettlementProvider {
        return readWaiter(caller);
    },
    waitIfSettling(): Promise<void> | undefined {
        return readWaiter('undoRecordingSettlementPort.waitIfSettling')();
    },
    async waitUntilSettled(): Promise<void> {
        await undoRecordingSettlementPort.read('undoRecordingSettlementPort.waitUntilSettled')();
    },
};

/** Waits for any in-flight recording settlement before starting `operation`, avoiding an extra microtask when idle. */
export function runAfterPendingRecordingSettlement<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const settlement = undoRecordingSettlementPort.waitIfSettling();
    return settlement ? settlement.then(operation) : operation();
}
