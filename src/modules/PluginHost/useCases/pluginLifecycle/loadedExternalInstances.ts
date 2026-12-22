/**
 * Instance ids of native plugins already instantiated in the current live audio
 * graph generation.
 *
 * Activation is idempotent against this set: repeated strip rebuilds — every
 * `ensureTrackStrips` from project open, Play, and record — must not re-issue a
 * load or restore IPC for an instance that is already live. The set is cleared
 * when the audio graph is torn down (project open/switch) so the next generation
 * re-activates persisted native plugins.
 *
 * Ephemeral runtime state, not project truth.
 */
export const loadedExternalInstances = new Set<string>();

/**
 * The plugin each loaded instance is, kept in lockstep with
 * `loadedExternalInstances`: a teardown that carries an instance's live state
 * records which plugin produced it, and names that plugin when the read fails.
 */
export const loadedExternalInstancePluginIds = new Map<string, string>();

/** The device name each instance was activated for, which is what a message to the musician calls it. */
export const loadedExternalInstancePluginNames = new Map<string, string>();

/**
 * The portable id of the scanned row each loaded instance was loaded from, absent
 * when no row was known. A capture writes it beside the state that plugin produced.
 */
export const loadedExternalInstancePortableIds = new Map<string, string>();
