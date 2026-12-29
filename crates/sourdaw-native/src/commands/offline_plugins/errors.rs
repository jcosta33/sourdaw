use crate::commands::plugins::PluginCommandError;
use crate::host::native_bridge::PluginControlRefusal;
use daw_engine::offline::OfflineCommandError;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_plugin_host::PluginError;
use std::fmt;
use std::sync::PoisonError;

/// How many cancels for renders that have not started yet are remembered.
///
/// A cancel can overtake its render — the two travel on separate calls — and
/// must still cancel it, so a cancel for an id no render holds is kept. It is
/// also what a cancel for a finished or unknown id looks like, so the record is
/// bounded and forgets the oldest first: a cancel that waited this long for a
/// render that never came was for nothing.
pub const PENDING_CANCEL_LIMIT: usize = 64;

/// How many finished render ids are remembered, so a cancel that arrives
/// after its render ended is recognised as late rather than kept for the next
/// render to reuse the id. Bounded and oldest-first, like the pending cancels.
pub const FINISHED_RENDER_LIMIT: usize = 64;

/// The longest render id a render or a cancel accepts, in bytes. Every
/// pending cancel and finished id is kept as a copy of one, so the bound is
/// what keeps those records small.
pub const RENDER_ID_MAX_BYTES: usize = 128;

/// The text every refused render id's error starts with.
pub const OFFLINE_RENDER_ID_INVALID: &str = "offline-render-id-invalid";

/// Refuse a render id that is empty or longer than [`RENDER_ID_MAX_BYTES`].
pub(crate) fn check_render_id(render_id: &str) -> Result<(), OfflineRenderError> {
    if render_id.is_empty() {
        return Err(OfflineRenderError::RenderIdEmpty);
    }
    if render_id.len() > RENDER_ID_MAX_BYTES {
        return Err(OfflineRenderError::RenderIdTooLong {
            length: render_id.len(),
        });
    }
    Ok(())
}

/// The text every cancelled render's error starts with — a contract the
/// renderer side matches on.
pub const OFFLINE_RENDER_CANCELLED: &str = "offline-render-cancelled";

/// How many offline renders may be in flight at once, named or not.
///
/// One export plus one agent render are the most the renderer's render lock
/// lets run together, and each may hold a full-length output buffer.
pub const MAX_OFFLINE_RENDERS_IN_FLIGHT: usize = 2;

/// The text a render refused for want of a slot starts with.
pub const OFFLINE_RENDER_LIMIT_REACHED: &str = "offline-render-limit-reached";

/// The text a render refused once quit has cancelled every render starts with.
pub const OFFLINE_RENDER_CLOSED: &str = "offline-render-closed";

/// Why an offline render, or a cancel of one, refused.
///
/// `Display` is the text the renderer receives, byte-identical to the text it
/// replaced (ADR 0059); `isNativeOfflineRenderCancelled.ts` matches the
/// [`OFFLINE_RENDER_CANCELLED`] prefix of [`Self::Cancelled`].
#[derive(Debug)]
pub(crate) enum OfflineRenderError {
    RenderIdEmpty,
    RenderIdTooLong {
        length: usize,
    },
    /// Every slot is held ([`MAX_OFFLINE_RENDERS_IN_FLIGHT`]).
    LimitReached,
    /// Quit has cancelled every render and refuses every later one.
    Closed,
    RenderIdInUse {
        render_id: String,
    },
    /// A second section pull reached a session whose worker is already
    /// rendering one: sections are sequential.
    SessionBusy {
        render_id: String,
    },
    /// A pull named an id no retained sectioned session holds.
    SessionUnknown {
        render_id: String,
    },
    /// The retained session's dedicated render worker could not start.
    SessionStart {
        cause: String,
    },
    /// A state store's mutex was poisoned.
    Lock {
        store: &'static str,
        cause: String,
    },
    Cancelled {
        render_id: Option<String>,
        frames: usize,
    },
    /// The offline renderer refused a command.
    Command(OfflineCommandError),
    TooManyPlugins {
        count: usize,
    },
    /// One instance refused, named by device and plugin. Boxed so the refusal's
    /// own sources do not size every render result.
    Plugin {
        device_id: String,
        plugin_name: String,
        refusal: Box<OfflinePluginRefusal>,
    },
}

impl OfflineRenderError {
    pub(crate) fn lock<Guard>(store: &'static str) -> impl FnOnce(PoisonError<Guard>) -> Self {
        move |error| Self::Lock {
            store,
            cause: error.to_string(),
        }
    }
}

impl fmt::Display for OfflineRenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RenderIdEmpty => write!(
                f,
                "{OFFLINE_RENDER_ID_INVALID}: a render id must not be empty"
            ),
            Self::RenderIdTooLong { length } => write!(
                f,
                "{OFFLINE_RENDER_ID_INVALID}: a render id must be at most {RENDER_ID_MAX_BYTES} \
                 bytes; this one is {length}"
            ),
            Self::LimitReached => write!(
                f,
                "{OFFLINE_RENDER_LIMIT_REACHED}: {MAX_OFFLINE_RENDERS_IN_FLIGHT} offline renders \
                 are already in flight; this one was refused before anything was mapped or \
                 built for it"
            ),
            Self::Closed => write!(
                f,
                "{OFFLINE_RENDER_CLOSED}: the application is quitting, so no offline render starts"
            ),
            Self::RenderIdInUse { render_id } => write!(
                f,
                "offline-render-id-in-use: a render under id '{render_id}' is already in flight"
            ),
            Self::SessionBusy { render_id } => write!(
                f,
                "offline-render-session-busy: render '{render_id}' is already rendering a section; \
                 pull the next section after the previous one returns"
            ),
            Self::SessionUnknown { render_id } => write!(
                f,
                "offline-render-session-unknown: no sectioned render is in flight under id \
                 '{render_id}'"
            ),
            Self::SessionStart { cause } => {
                write!(f, "offline-render-session-start: {cause}")
            }
            Self::Lock { store, cause } => write!(f, "Failed to lock {store}: {cause}"),
            Self::Cancelled { render_id, frames } => {
                write!(f, "{OFFLINE_RENDER_CANCELLED}: render")?;
                if let Some(render_id) = render_id {
                    write!(f, " '{render_id}'")?;
                }
                write!(
                    f,
                    " was cancelled after {frames} frames; nothing was returned"
                )
            }
            Self::Command(error) => write!(f, "{error}"),
            Self::TooManyPlugins { count } => write!(
                f,
                "offline-render-plugin: the render binds {count} hosted effects, past the {} \
                 the offline effect table reserves for hosted plugins",
                HOSTED_PLUGIN_RESERVE
            ),
            Self::Plugin {
                device_id,
                plugin_name,
                refusal,
            } => write!(
                f,
                "offline-render-plugin: device '{device_id}' (plugin '{plugin_name}') cannot \
                 render offline: {refusal}"
            ),
        }
    }
}

impl std::error::Error for OfflineRenderError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Command(error) => Some(error),
            Self::Plugin { refusal, .. } => Some(refusal.as_ref()),
            _ => None,
        }
    }
}

/// Why one offline instance refused the render.
#[derive(Debug)]
pub(crate) enum OfflinePluginRefusal {
    Unserved {
        missed: u64,
    },
    /// The control path could not read the wrapper's failure latch.
    ProcessingUnreadable(PluginControlRefusal),
    FailedABlock,
    NeverStartedProcessing,
    Unloaded,
    Replaced,
    PendingParameterWrites,
    StateUnreadable(PluginCommandError),
    /// Resolving the backend, constructing or activating the instance.
    Load(PluginCommandError),
    StateNotRestored(PluginError),
    /// The control path's own refusal while restoring the state.
    Control(PluginControlRefusal),
}

impl fmt::Display for OfflinePluginRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unserved { missed } => write!(
                f,
                "it was not served {missed} block(s) of the render, which would pass through dry"
            ),
            Self::ProcessingUnreadable(reason) => write!(
                f,
                "whether it processed every block could not be read: {reason}"
            ),
            Self::FailedABlock => f.write_str(
                "it failed to process a block of the render, which its host passed through \
                 unprocessed",
            ),
            Self::NeverStartedProcessing => f.write_str(
                "it refused to start processing, so its host passed blocks of the render \
                 through unprocessed",
            ),
            Self::Unloaded => {
                f.write_str("its live instance was unloaded while the render started")
            }
            Self::Replaced => {
                f.write_str("its live instance was replaced while the render started")
            }
            Self::PendingParameterWrites => f.write_str(
                "its live state could not be read: the plugin has parameter writes pending that \
                 the live engine has not processed yet",
            ),
            Self::StateUnreadable(reason) => {
                write!(f, "its live state could not be read: {reason}")
            }
            Self::Load(reason) => write!(f, "{reason}"),
            Self::StateNotRestored(reason) => {
                write!(f, "its live state could not be restored: {reason}")
            }
            Self::Control(refusal) => write!(f, "{refusal}"),
        }
    }
}

impl std::error::Error for OfflinePluginRefusal {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::StateUnreadable(error) | Self::Load(error) => Some(error),
            Self::StateNotRestored(error) => Some(error),
            Self::ProcessingUnreadable(refusal) | Self::Control(refusal) => Some(refusal),
            _ => None,
        }
    }
}
