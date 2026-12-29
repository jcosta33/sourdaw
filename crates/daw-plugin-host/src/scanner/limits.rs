//! Scan bounds the worker enforces and the parent re-applies to its answers.

/// How many folders below a scan root the walk descends. The walk keeps every
/// folder it is inside open, with its listing, and recurses once per level, and
/// a relative open has no path-length ceiling to stop it, so a deep enough tree
/// would exhaust the process's descriptors or the thread's stack. Plugin folders
/// nest a few levels.
pub(super) const MAX_WALK_DEPTH: usize = 32;
pub(super) const MAX_SCANNED_PARAMETER_DESCRIPTORS: u32 = 256;
pub(super) const MAX_SCANNED_PARAMETER_NAME_BYTES: usize = 128;
pub(super) const MAX_SCANNED_PARAMETER_METADATA_BYTES: usize = 32 * 1024;

/// The most plugins one bundle's factory may declare before the scan refuses it.
///
/// `get_plugin_count` is a bundle-supplied `u32` and therefore an untrusted
/// loop bound, like every other count the scanner walks. A bundle claiming
/// four billion plugins would otherwise hold the worker inside a walk until
/// its deadline killed it and report as broken rather than as unusual. Real
/// bundles declare a handful.
///
/// `pub` because the persisted plugin registry multiplies its own row cap by
/// this number (`sourdaw_native::host::plugin_registry_store`). A store that
/// restated it could hold a value below the one the scan enforces, and would
/// then refuse, at every launch, documents this build's own scan wrote.
pub const MAX_SCANNED_BUNDLE_PLUGINS: u32 = 32;

/// The most audio ports, per direction, the scanner will walk on one plugin.
///
/// `clap_plugin_audio_ports::count` is a plugin-supplied `u32`, so it is an
/// untrusted loop bound: a plugin returning `u32::MAX` would otherwise hold the
/// worker inside a four-billion-iteration walk until its deadline killed it, and
/// that plugin would report as broken rather than as unusual. Real plugins
/// declare a handful.
pub(super) const MAX_SCANNED_AUDIO_PORTS: u32 = 64;

/// The most audio channels, per direction, a scanned port list may sum to.
///
/// Bounds `channel_count` the way the port cap bounds the port count: the sum is
/// what reaches the browse list, and a plugin declaring an absurd channel count
/// on a legal number of ports is describing something no host can route.
pub(super) const MAX_SCANNED_AUDIO_CHANNELS: u32 = 1024;

/// What one parameter's name and module cost against
/// [`MAX_SCANNED_PARAMETER_METADATA_BYTES`]. One formula for the helper's own
/// running total and for [`validate_scanned_instance`], so the two cannot drift.
pub(super) fn parameter_metadata_cost(name: &str, module: Option<&str>) -> usize {
    name.len() + module.map_or(0, str::len) + std::mem::size_of::<u32>() + 32
}
