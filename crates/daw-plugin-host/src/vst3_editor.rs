//! Hosting one VST3 plugin's editor.
//!
//! The plugin owns the view (`IPlugView`); the host owns the window it is drawn
//! into and the frame (`IPlugFrame`) the view talks back through. The order the
//! two are joined in is a contract, not a preference: `setFrame` comes before
//! `attached`, because a view that is attached with no frame has nowhere to send
//! the resize it performs while laying itself out, and `removed` comes before
//! the view is released, because releasing an attached view leaves the plugin's
//! child window parented to a window the host is about to destroy.
//!
//! A live parent is what that order needs, and supplying one is the shell's
//! obligation rather than this module's: a shell stops the platform's own close
//! of an editor window, reports it while the native window is still standing,
//! and destroys the window only once the teardown has returned. It bounds that
//! wait, because an editor a user cannot close is the worse failure — so a
//! plugin that never lets go loses its parent instead of holding the window
//! open. Nothing here can check any of it, because a report carries no window,
//! so it is the shell's to keep like the thread rule below.
//!
//! None of this is reachable from the audio thread, and none of it takes a lock
//! the audio thread holds. `IPlugView` is specified to be driven from the thread
//! that owns the parent window, and the host carries the editor's lifecycle
//! there: every path that opens or closes an editor — the GUI commands, the
//! OS-close reset, the exit cascade, and an unload that removes a device while
//! its editor is open — claims the runtime owner's control gate on its own
//! worker, which is what serialises view lifecycle against every other control
//! call, and then hands the view calls themselves to the UI thread and waits.
//! The claim never travels with them, because a UI thread waiting for a control
//! gate is a UI thread that cannot answer the call the gate's holder is waiting
//! on. That is the contract this module is written against, and it is the
//! caller's to keep: nothing here can check which thread it was entered on.
//!
//! The editor-support probe is inside that contract, not an exception to it.
//! VST3 has no view-free way to ask the question: no controller-side
//! `hasEditor` exists, and a class's category string ("Instrument", "Fx") says
//! what a plugin processes, never whether it draws — so `createView` is the
//! query, a null answer is the format's way of saying there is no editor, and
//! asking means creating and releasing a real view. That ask is an editor call
//! like any other: the loader carries it to the shell's UI thread before any
//! window exists and before the runtime is registered anywhere, the backend
//! caches the answer it returns, and every later capability read answers from
//! that cache without creating a view. `Vst3Editor`'s own `Drop` remains the
//! one entry outside the contract, running wherever the runtime is finally
//! released; it is known and tracked separately, and it is not on the
//! open/close path above.
//!
//! `ViewRect` is not one unit on every platform. macOS states it in logical
//! points and the window server applies the backing scale, while Windows and
//! X11 state it in physical pixels and expect the host to have told the plugin
//! what scale it is running at. That is why
//! [`IPlugViewContentScaleSupport`](vst3::Steinberg::IPlugViewContentScaleSupport)
//! is set on those two platforms and not on macOS, and why every size crossing
//! between a view and the host's window seam is converted at that boundary.

mod editor;
mod error;
mod frame;
mod session;

pub use editor::{plugin_offers_an_editor, Vst3Editor};
pub use error::EditorError;
pub use frame::{EditorFrameState, HostEditorFrame};
pub use session::{EditorSession, EditorSize};

#[cfg(unix)]
pub(crate) use frame::com_identity;
#[cfg(test)]
pub(crate) use session::platform_states_content_scale;
