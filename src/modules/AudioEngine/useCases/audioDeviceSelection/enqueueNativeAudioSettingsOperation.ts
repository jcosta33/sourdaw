let nativeAudioSettingsChain: Promise<unknown> = Promise.resolve();

/** Serialize native audio settings init, refresh, and reconfigure operations on one FIFO promise chain. */
export function enqueueNativeAudioSettingsOperation<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const next = nativeAudioSettingsChain.then(operation, operation);
    nativeAudioSettingsChain = next;
    void next.catch(() => undefined);
    return next;
}
