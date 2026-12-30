//! Plugin GUI window management.
//!
//! A plugin editor is drawn by the plugin into a bare native window the host
//! creates and owns. Creating that window is the shell's job
//! ([`PluginWindowHost`]); the lifecycle around it — open, publish, resize,
//! close, and the bookkeeping that decides whether an editor is open at all —
//! is this module's, and it reaches every format through `AudioPlugin`.
//!
//! Both formats make that lifecycle thread-affine, so every call into a plugin's
//! editor crosses to the shell's thread through
//! [`ControlVisit::on_ui_thread`](crate::host::native_bridge::ControlVisit::on_ui_thread).
//! The order is the same everywhere and it is what keeps the shell answering:
//! the runtime owner's control gate is taken on this worker, and only the plugin
//! call itself crosses. A gate taken on that thread instead would park it
//! behind whatever holds the gate, and whatever holds the gate is waiting for
//! that same thread.
//!
//! No editor call holds the audio access seam across that crossing. The seam is
//! claimed once the call has landed on the shell's thread and let go when the
//! plugin call returns, so a shell busy with something else delays the editor,
//! never the plugin's audio. Landed, the call makes one non-blocking try: the
//! shell's thread never waits for the seam, whatever the audio thread is doing.
//! A busy seam sends the call back to this worker, which holds the gate, backs
//! off and hops again until the editor control timeout, then refuses.

mod close;
mod close_all;
mod control;
mod errors;
mod open;
mod types;

pub use self::close::close_plugin_gui;
pub use self::close::hide_all_plugin_guis;
pub use self::close::reset_plugin_gui_state_after_os_close;
pub use self::close::show_all_plugin_guis;
pub use self::close_all::close_all_plugin_guis;
pub use self::control::apply_plugin_gui_scale;
pub use self::control::is_plugin_gui_supported;
pub use self::control::resize_plugin_gui;
pub use self::open::open_plugin_gui;
pub use self::types::PluginEditorSize;
pub use self::types::PluginGuiCloseReport;
pub use self::types::PluginGuiClosed;
pub use self::types::PluginGuiInfo;
pub use self::types::PLUGIN_GUI_CLOSED_EVENT;

pub(crate) use self::close_all::close_every_plugin_gui;
pub(crate) use self::errors::PluginGuiError;

#[cfg(test)]
use self::close::close_editor_and_window;
#[cfg(test)]
use self::close::retire_stale_editor_for_reopen;
#[cfg(test)]
use self::close_all::resolve_unreached_without_waiting;
#[cfg(test)]
use self::close_all::UnreachedOutcome;
#[cfg(test)]
use self::control::owning_runtime_after_attach_transit;
#[cfg(test)]
use self::control::ATTACH_TRANSIT_WAIT;
#[cfg(test)]
use self::control::EDITOR_CONTROL_TIMEOUT;
#[cfg(test)]
use self::open::claim_editor_record_for_opened_window;
#[cfg(test)]
use self::open::cleanup_opened_engine_gui_after_rejected_lifecycle;
#[cfg(test)]
use self::open::open_editor_in_new_window;
#[cfg(test)]
use self::open::open_editor_or_release_host_window;
#[cfg(test)]
use self::open::open_editor_reporting_resizability;
#[cfg(test)]
use self::open::open_editor_with_host_window_stated_first;
#[cfg(test)]
use self::open::publish_engine_gui_window_with_lifecycle_checks;
#[cfg(test)]
use self::open::publish_plugin_gui_window_in_label_order;
#[cfg(test)]
use self::open::HostWindow;

#[cfg(test)]
mod tests;
