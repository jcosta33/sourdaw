/** What `ipcRenderer.invoke` puts in front of the text of an error thrown in the main process. */
const ELECTRON_INVOKE_PREFIX = /^Error invoking remote method '[^']*': (?:\w*Error: )?/u;

/** The host's refusal in its own words, which is what the rack shows and compares. */
export function withoutInvokePrefix(error: unknown): unknown {
    if (!(error instanceof Error)) {
        return error;
    }
    const message = error.message.replace(ELECTRON_INVOKE_PREFIX, '');
    if (message === error.message) {
        return error;
    }
    return new Error(message, { cause: error });
}
