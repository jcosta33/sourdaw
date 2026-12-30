//! The host side of a VST3 connection: the objects a plugin is given, and the
//! state it writes through them.
//!
//! A VST3 plugin talks back to its host through three objects it never
//! allocates: `IHostApplication` (identity, and the factory for the shared
//! objects the format lets a plugin ask the host for), `IPlugInterfaceSupport`
//! (which optional host interfaces exist), and `IComponentHandler` — extended
//! by `IComponentHandler2`, whose `setDirty` is how an edit the plugin made
//! behind the host's back reaches the project's dirty mark — for parameter
//! gestures and restart requests. All three live here, together with
//! [`Vst3HostState`] — the record of everything a plugin has told the host that
//! the host has not acted on yet.
//!
//! Nothing here calls back into the plugin.
//!
//! What each object may do is set by the thread VST3 binds it to, and the two
//! groups differ:
//!
//! * `IComponentHandler` — with its `IComponentHandler2` extension — is the
//!   *controller's* handler, and the format binds the
//!   controller to the UI thread. Its methods are still written lock-free and
//!   allocation-free — a plugin that ignores that rule and edits from its
//!   processor then costs this host nothing, which is why the gesture and
//!   deferred-message queues are fixed-size slot arrays rather than channels.
//! * `IHostApplication::createInstance`, and the `IMessage` and `IAttributeList`
//!   it returns, allocate and lock. They have to: the plugin owns the lifetime of
//!   the object it asks for, so the host cannot hand out preallocated storage,
//!   and an attribute list is a keyed map by definition. VST3 expects a plugin to
//!   compose messages off its processing path for exactly this reason.
//!
//! Sourdaw's own audio thread reaches none of this.

use vst3::com_scrape_types::Guid;
use vst3::Steinberg::Vst::String128;
use vst3::Steinberg::TUID;

const SLOT_EMPTY: u8 = 0;
const SLOT_WRITING: u8 = 1;
const SLOT_READY: u8 = 2;

mod component_handler;
mod context;
mod deferred;
mod gestures;
mod host_application;
mod host_objects;
mod state;

#[cfg(test)]
mod tests;

pub use component_handler::Vst3ComponentHandler;
pub use context::Vst3HostContext;
pub use deferred::{MessageTarget, PendingMessage};
pub use host_application::Vst3HostApplication;
pub use host_objects::{Vst3AttributeList, Vst3Message};
pub use state::{Vst3HostState, COMPONENT_RESTART_FLAGS};

pub(crate) use gestures::{accepted_processor_report, MAX_PARAMETER_GESTURES};

/// Whether a 16-byte class or interface id names the given interface.
///
/// `TUID` is a `c_char` array and a `Guid` is a `u8` array of the same bytes;
/// the platform-dependent byte order the format uses is already baked into both,
/// so this compares them as raw bytes and nothing reorders anything.
fn tuid_matches(candidate: &TUID, iid: &Guid) -> bool {
    candidate
        .iter()
        .zip(iid.iter())
        .all(|(left, right)| *left as u8 == *right)
}

/// The `TUID` spelling of an interface id, for the calls that take one.
pub fn tuid_from_guid(iid: &Guid) -> TUID {
    let mut tuid: TUID = [0; 16];
    for (slot, byte) in tuid.iter_mut().zip(iid.iter()) {
        *slot = *byte as std::ffi::c_char;
    }
    tuid
}

/// Write a UTF-8 string into a VST3 `String128`, truncating at the buffer and
/// always leaving it null-terminated.
fn write_string128(target: &mut String128, value: &str) {
    let mut index = 0;
    for unit in value.encode_utf16() {
        if index + 1 >= target.len() {
            break;
        }
        target[index] = unit;
        index += 1;
    }
    target[index] = 0;
}

/// Read a VST3 `String128` back as a Rust string, stopping at the terminator.
pub fn read_string128(value: &String128) -> String {
    let length = value
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(value.len());
    String::from_utf16_lossy(&value[..length])
}
