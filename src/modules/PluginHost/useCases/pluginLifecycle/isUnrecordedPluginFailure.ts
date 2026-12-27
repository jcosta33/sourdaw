/**
 * The fixed wording of the native host's refusal for a plugin it has no registry
 * entry or scanned location for (`PluginCommandError::NotInRegistry` in
 * `crates/sourdaw-native/src/commands/plugins/plugin_error.rs`, the one producer). The rest of
 * that refusal names the plugin by id. The desktop bridge wraps a native error's
 * message in its own text, so the wording is looked for inside the reason.
 */
const UNRECORDED_PLUGIN_REFUSAL = 'is not in the plugin registry and no scanned location is recorded for it.';

export function isUnrecordedPluginFailure(reason: string): boolean {
    return reason.includes(UNRECORDED_PLUGIN_REFUSAL);
}
