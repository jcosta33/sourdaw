//! The refusals a Crumbs operation returns below the napi edge; the shell
//! converts them with `to_string()`, and the TypeScript boundary matches the
//! `already exists` text to treat a duplicate create as success (ADR 0059).

use daw_engine::scheduler::CRUMBS_CAPTURE_RESERVE;
use daw_engine::CommandError;

/// A refused Crumbs operation below the napi edge, which converts it with
/// `to_string()`. `syncCrumbsNativeInstances.ts` matches the `already exists`
/// text to treat a duplicate create as success (ADR 0059). None of these is
/// built on the audio callback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CrumbsRefusal {
    AlreadyExists {
        instance_id: String,
    },
    /// The slot's command ring had no room for the write.
    CommandQueueFull,
    /// A dormant instance was asked for a gesture only a running audio thread
    /// can answer.
    EngineNotRunning,
    /// The session already holds `CRUMBS_CAPTURE_RESERVE` live instances.
    CaptureHeadroomExhausted,
    /// The engine refused the slot's registration batch whole.
    SlotRefused(CommandError),
    /// The registration batch was pushed in part.
    SlotPublishedInPart {
        pushed: usize,
        total: usize,
        error: CommandError,
    },
    /// A mutex this operation needs was poisoned; `cause` is the poison
    /// error's own text.
    LockPoisoned {
        lock: &'static str,
        cause: String,
    },
    UnknownParameter {
        name: String,
    },
}

impl CrumbsRefusal {
    pub(super) fn lock_poisoned(lock: &'static str, cause: &impl std::fmt::Display) -> Self {
        Self::LockPoisoned {
            lock,
            cause: cause.to_string(),
        }
    }
}

impl std::fmt::Display for CrumbsRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AlreadyExists { instance_id } => {
                write!(f, "Crumbs instance '{instance_id}' already exists")
            }
            Self::CommandQueueFull => f.write_str("Command queue full"),
            Self::EngineNotRunning => f.write_str("Native engine not running"),
            Self::CaptureHeadroomExhausted => write!(
                f,
                "the session holds its maximum of {CRUMBS_CAPTURE_RESERVE} live crumbs instances"
            ),
            Self::SlotRefused(reason) => write!(f, "{reason}"),
            Self::SlotPublishedInPart {
                pushed,
                total,
                error,
            } => write!(
                f,
                "the crumbs slot was published in part ({pushed} of {total} commands): {error}"
            ),
            Self::LockPoisoned { lock, cause } => write!(f, "Failed to lock {lock}: {cause}"),
            Self::UnknownParameter { name } => write!(f, "Unknown crumbs parameter: {name}"),
        }
    }
}

impl std::error::Error for CrumbsRefusal {}
