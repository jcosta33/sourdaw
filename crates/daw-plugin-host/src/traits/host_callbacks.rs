//! Host-supplied wake closures and the plugin-initiated asks they carry.

/// Host-supplied wake invoked whenever a plugin flags a latency change.
///
/// Runs on whatever thread the plugin called the host callback from, so it must
/// not block, allocate unboundedly, or re-enter the wrapper. The host
/// application installs it to wake its own control path; keeping it an opaque
/// closure is what lets this crate stay free of any transport dependency.
///
/// Seam vocabulary rather than a CLAP one: every format has a plugin-initiated
/// latency change, and each backend's host callbacks install one of these.
pub type LatencyChangeNotifier = Box<dyn Fn() + Send + Sync>;

/// Something a plugin asked its host for from inside its own callback.
///
/// These arrivals share one shape, which is why they share one wake: the plugin
/// calls a host callback on a thread that may do no real work, the backend
/// records the fact lock-free, and the wake carries the follow-up onto the
/// host's control path. What the follow-up is differs; where it may run does not.
///
/// Every variant here is raised from a callback its format marks `[main-thread]`,
/// and the wake behind them allocates. An ask a plugin may raise from the audio
/// thread therefore has no variant here at all: `clap_host.request_callback`
/// and `clap_host_gui.request_resize`, which
/// CLAP marks `[thread-safe]`, are recorded as a flag or a size slot plus a
/// process-wide hint and answered by the request watcher's sweep or the
/// parameter drain, because a channel send on the render thread is a missed
/// device period.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PluginHostRequest {
    /// The plugin's own state changed — a knob moved in its editor, a preset
    /// loaded inside it — so the project holding it has unsaved changes.
    StateDirty,
    /// The plugin's parameter list changed and the host's copy of it describes a
    /// plugin that no longer exists. Re-enumerating means calling the plugin
    /// back, which the callback's own thread may not do.
    ParametersRescan,
    /// The plugin changed what its component is — its buses, or the whole
    /// component — and asked to be deactivated and activated again so the host
    /// re-reads it. The cycle calls the plugin's own lifecycle, which both its
    /// format and this host bind to the host's UI thread, so the follow-up is
    /// carried there under the runtime owner's exclusive claim. A VST3 change
    /// the host answers by reading the controller again, with no cycle, is
    /// carried the same way.
    ComponentRestart,
}

/// Host-supplied wake fired when a plugin raises a [`PluginHostRequest`].
///
/// Runs on whatever thread the plugin called the host callback from, so it must
/// not block, allocate unboundedly, or re-enter the wrapper. Seam vocabulary
/// rather than a CLAP one: every format has plugin-initiated asks that the host
/// may only answer off the calling thread.
pub type PluginHostRequestNotifier = Box<dyn Fn(PluginHostRequest) + Send + Sync>;
