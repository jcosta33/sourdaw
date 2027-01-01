export type AcceptedExternalPluginState = Readonly<{
    stateChunk: string;
    authorityToken: object;
}>;

/**
 * The last plugin state chunk known to agree between this native instance
 * generation and project truth (from activation restore, save/capture accept,
 * explicit replacement push, or remote reconciliation).
 *
 * Keyed with the opaque capture-authority token so a recycled instance id
 * never inherits an older generation's baseline. Ephemeral runtime state,
 * never project truth.
 */
export const acceptedExternalPluginStates = new Map<string, AcceptedExternalPluginState>();

/**
 * Loaded instances that reported a local state or parameter edit before any
 * baseline chunk was established (for example, plugins created without an
 * initial `externalStateChunk`). Cleared once a baseline is accepted or the
 * instance leaves the runtime.
 */
export const locallyEditedExternalInstances = new Set<string>();

/**
 * The remote/saved chunk that most recently failed to restore on an instance,
 * keyed by authority token so repeated document-origin reconciles skip
 * retrying the same rejected chunk until a different chunk arrives.
 */
export const failedExternalPluginRestoreChunks = new Map<string, AcceptedExternalPluginState>();
