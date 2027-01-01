//! The seam's refusal type and its mapping from each backend's error.

use crate::clap_wrapper::ClapError;
use crate::vst3_wrapper::Vst3Error;

/// Why a loaded plugin refused a seam operation: its state, its editor, or a
/// latency re-query.
///
/// The seam's own refusal is [`PluginError::GuiUnsupported`], the answer of a
/// backend with no editor. Every other variant carries the backend's own
/// error, so a caller can tell which format refused and why without reading
/// text. Every variant is built on the control path.
#[derive(Debug)]
pub enum PluginError {
    /// The backend has no editor to open, resize or re-scale.
    GuiUnsupported,
    /// The CLAP backend refused.
    Clap(ClapError),
    /// The VST3 backend refused.
    Vst3(Vst3Error),
    /// The host withdrew the construction before the plugin was opened.
    ConstructionWithdrawn,
}

impl std::fmt::Display for PluginError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::GuiUnsupported => f.write_str("Plugin does not support GUI"),
            Self::Clap(error) => write!(f, "{error}"),
            Self::Vst3(error) => write!(f, "{error}"),
            Self::ConstructionWithdrawn => {
                f.write_str("the host withdrew the construction before the plugin was opened")
            }
        }
    }
}

impl std::error::Error for PluginError {}

impl From<ClapError> for PluginError {
    fn from(error: ClapError) -> Self {
        Self::Clap(error)
    }
}

impl From<Vst3Error> for PluginError {
    fn from(error: Vst3Error) -> Self {
        Self::Vst3(error)
    }
}
