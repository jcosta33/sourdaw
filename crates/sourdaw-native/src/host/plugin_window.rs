//! Host seam for the bare native windows CLAP editors are drawn into.
//!
//! A plugin editor is not a webview: the host creates an empty native window,
//! hands the plugin its native handle, and the plugin draws into it. Creating
//! and destroying that window is the one part of the flow that belongs to the
//! desktop shell, so it lives behind this trait; the CLAP lifecycle, the
//! bookkeeping and the close/hide/show decisions belong to the command body and
//! stay in this crate.
//!
//! The seam carries the shell's UI thread as well as its windows
//! ([`crate::host::ui_thread::UiThread`]), because they are the same thing: a
//! window may only be touched from the thread that made it, and so may the
//! plugin editor drawn into it.
//!
//! No method here may be called from the audio thread — every one of them
//! reaches the platform's window server.

mod contract;
mod label;
mod native_handle;

/// A window host with a UI thread of its own, for the tests of every path that
/// has to reach one.
///
/// Shared rather than per-module because "which thread reached the plugin" is
/// asked of the GUI commands and of the unload path alike, and two copies of the
/// fake would let one of them drift into answering it the easy way.
#[cfg(test)]
pub mod testing;

#[cfg(test)]
mod tests;

pub use contract::apply_editor_size_on_ui_thread;
pub use contract::plugin_editor_needs_always_on_top;
pub use contract::NoWindowHost;
pub use contract::PluginEditorWindow;
pub use contract::PluginWindowError;
pub use contract::PluginWindowHost;
pub use label::next_editor_open_sequence;
pub use label::plugin_editor_window_label;
pub use label::MAIN_WINDOW_LABEL;
pub use label::PLUGIN_WINDOW_LABEL_PREFIX;
pub use native_handle::native_editor_handle_ptr;
pub use native_handle::native_handle_from_bytes;
