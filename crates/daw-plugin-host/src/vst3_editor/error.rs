/// Why a VST3 editor could not be opened, re-scaled or resized.
///
/// Built on the control path that drives the editor window, never on the
/// audio thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EditorError {
    /// The windowing session has no embedding path at all.
    SessionRefused {
        refusal: &'static str,
        plugin_name: String,
    },
    /// This platform has no VST3 view type to embed with.
    NoEmbeddingPath { plugin_name: String },
    /// The controller creates no editor view.
    NoEditor { plugin_name: String },
    /// The view does not support this platform's view type.
    PlatformTypeUnsupported { plugin_name: String },
    /// The view does not answer `queryInterface` for itself.
    ViewIdentityUnanswered { plugin_name: String },
    /// The host frame could not be borrowed as an `IPlugFrame`.
    FrameUnavailable { plugin_name: String },
    /// `setFrame` refused the host frame.
    FrameRefused { plugin_name: String },
    /// `attached` refused the host window.
    AttachRefused { plugin_name: String },
    /// The view states no size before or after attaching.
    NoStatedSize { plugin_name: String },
    /// The view states no size at the new display scale.
    NoSizeToRescale,
    /// The view cannot be resized by the host.
    FixedSize,
    /// Another resize handshake holds the guard.
    ResizeInProgress,
    /// `checkSizeConstraint` refused the request.
    SizeRefused,
    /// `checkSizeConstraint` constrained the size to an empty rectangle.
    SizeConstrainedToNothing,
    /// `onSize` refused the constrained size.
    ConstrainedSizeRefused,
}

impl std::fmt::Display for EditorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionRefused {
                refusal,
                plugin_name,
            } => write!(f, "{refusal} ('{plugin_name}')"),
            Self::NoEmbeddingPath { plugin_name } => write!(
                f,
                "[VST3] '{plugin_name}': this platform has no VST3 editor embedding path"
            ),
            Self::NoEditor { plugin_name } => write!(f, "[VST3] '{plugin_name}' offers no editor"),
            Self::PlatformTypeUnsupported { plugin_name } => write!(
                f,
                "[VST3] '{plugin_name}' has an editor, but not one this platform can embed"
            ),
            Self::ViewIdentityUnanswered { plugin_name } => write!(
                f,
                "[VST3] '{plugin_name}': its editor view does not answer for its own identity"
            ),
            Self::FrameUnavailable { plugin_name } => {
                write!(f, "[VST3] '{plugin_name}': the host frame is unavailable")
            }
            Self::FrameRefused { plugin_name } => {
                write!(f, "[VST3] '{plugin_name}' refused the host's plug frame")
            }
            Self::AttachRefused { plugin_name } => write!(
                f,
                "[VST3] '{plugin_name}' refused to attach its editor to the host window"
            ),
            Self::NoStatedSize { plugin_name } => write!(
                f,
                "[VST3] '{plugin_name}' would not state a size for its editor"
            ),
            Self::NoSizeToRescale => f.write_str("[VST3] this editor states no size to re-scale"),
            Self::FixedSize => f.write_str("[VST3] this editor is a fixed size"),
            Self::ResizeInProgress => f.write_str("[VST3] a resize handshake is already running"),
            Self::SizeRefused => f.write_str("[VST3] this editor refused the requested size"),
            Self::SizeConstrainedToNothing => {
                f.write_str("[VST3] this editor constrained the size to nothing")
            }
            Self::ConstrainedSizeRefused => {
                f.write_str("[VST3] this editor refused to move to the constrained size")
            }
        }
    }
}

impl std::error::Error for EditorError {}

#[cfg(test)]
mod tests;
