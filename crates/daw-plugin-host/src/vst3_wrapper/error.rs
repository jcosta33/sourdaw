//! VST3 errors and their host-facing messages.

use super::*;

/// Why a VST3 instance could not be opened, activated, saved, restored, or
/// driven through its editor.
///
/// Every variant is built on the control path. The process path reports a
/// refusal through flags and never builds one of these.
#[derive(Debug)]
pub enum Vst3Error {
    /// The stored blob is shorter than its header.
    StateTooShort,
    /// The stored blob does not carry this host's magic.
    StateForeign,
    /// The stored blob was written by a newer state version.
    StateNewerVersion {
        version: u16,
    },
    /// The header's lengths overflow.
    StateImpossibleLength,
    /// The blob is shorter than its header declares.
    StateTruncated,
    /// The descriptor id is not a class id.
    ClassId(ClassIdError),
    /// The bundle's module could not be opened.
    Module(ModuleError),
    /// The bundle's factory lists no class with the descriptor's id.
    ClassNotImplemented {
        bundle: PathBuf,
        descriptor_id: String,
    },
    /// `initialize` refused the host context.
    InitializeRefused {
        name: String,
    },
    /// `createInstance` refused the component.
    FactoryRefusedComponent {
        name: String,
    },
    /// `createInstance` succeeded with no component.
    NoComponent {
        name: String,
    },
    /// `createInstance` refused the controller.
    FactoryRefusedController {
        name: String,
    },
    /// `createInstance` succeeded with no controller.
    NoController {
        name: String,
    },
    /// The component exposes no `IAudioProcessor`.
    NoAudioProcessor {
        name: String,
    },
    /// No bus layout the host can feed was agreed.
    BusLayout(BusLayoutError),
    DeactivationRefused {
        name: String,
    },
    DetectorSetupRefused {
        name: String,
    },
    AuxOutputSetupRefused {
        name: String,
    },
    /// `setupProcessing` refused the host's setup.
    ProcessingSetupRefused {
        name: String,
    },
    /// `setActive(1)` refused.
    ActivateRefused {
        name: String,
    },
    /// An editor is already open on this instance.
    EditorAlreadyOpen {
        name: String,
    },
    /// The instance has no edit controller.
    NoEditController {
        name: String,
    },
    /// The editor refused to open, re-scale or resize.
    Editor(EditorError),
    /// A host-initiated editor operation found no open editor.
    NoOpenEditor {
        name: String,
    },
    /// `setupProcessing` refused after a latency change.
    LatencyResetupRefused {
        name: String,
    },
    /// `setActive(1)` refused after a latency change.
    LatencyReactivationRefused {
        name: String,
    },
    /// The component would not write its state.
    ProcessorStateUnreported {
        name: String,
    },
    /// The component refused the stored state.
    ProcessorStateRefused {
        name: String,
    },
}

impl std::fmt::Display for Vst3Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StateTooShort => f.write_str("VST3 state is too short to carry its own header"),
            Self::StateForeign => f.write_str("VST3 state was not written by this host"),
            Self::StateNewerVersion { version } => write!(
                f,
                "VST3 state version {version} was written by a newer host and cannot be read"
            ),
            Self::StateImpossibleLength => {
                f.write_str("VST3 state declares more bytes than can exist")
            }
            Self::StateTruncated => {
                f.write_str("VST3 state is shorter than its own header declares")
            }
            Self::ClassId(error) => write!(f, "{error}"),
            Self::Module(error) => write!(f, "{error}"),
            Self::ClassNotImplemented {
                bundle,
                descriptor_id,
            } => write!(
                f,
                "[VST3] '{}' does not implement class {descriptor_id}; its own factory lists no \
                 such class",
                bundle.display()
            ),
            Self::InitializeRefused { name } => write!(f, "[VST3] '{name}' refused to initialize"),
            Self::FactoryRefusedComponent { name } => {
                write!(f, "[VST3] factory refused to create '{name}'")
            }
            Self::NoComponent { name } => {
                write!(f, "[VST3] factory returned no component for '{name}'")
            }
            Self::FactoryRefusedController { name } => {
                write!(f, "[VST3] factory refused the controller of '{name}'")
            }
            Self::NoController { name } => {
                write!(f, "[VST3] factory returned no controller for '{name}'")
            }
            Self::NoAudioProcessor { name } => {
                write!(f, "[VST3] '{name}' exposes no audio processor")
            }
            Self::BusLayout(error) => write!(f, "{error}"),
            Self::DeactivationRefused { name } => {
                write!(f, "[VST3] '{name}' refused component deactivation")
            }
            Self::DetectorSetupRefused { name } => {
                write!(
                    f,
                    "[VST3] '{name}' refused the selected detector activation or changed its layout"
                )
            }
            Self::AuxOutputSetupRefused { name } => {
                write!(
                    f,
                    "[VST3] '{name}' refused the selected auxiliary output activation or changed its layout"
                )
            }
            Self::ProcessingSetupRefused { name } => {
                write!(f, "[VST3] '{name}' refused the host's processing setup")
            }
            Self::ActivateRefused { name } => write!(f, "[VST3] '{name}' refused to activate"),
            Self::EditorAlreadyOpen { name } => {
                write!(f, "[VST3] '{name}' already has an open editor")
            }
            Self::NoEditController { name } => write!(
                f,
                "[VST3] '{name}' has no edit controller, and so no editor"
            ),
            Self::Editor(error) => write!(f, "{error}"),
            Self::NoOpenEditor { name } => {
                write!(f, "[VST3] '{name}' has no open editor to address")
            }
            Self::LatencyResetupRefused { name } => {
                write!(f, "[VST3] '{name}' refused re-setup after a latency change")
            }
            Self::LatencyReactivationRefused { name } => write!(
                f,
                "[VST3] '{name}' refused reactivation after a latency change"
            ),
            Self::ProcessorStateUnreported { name } => {
                write!(f, "[VST3] '{name}' refused to report its processor state")
            }
            Self::ProcessorStateRefused { name } => write!(
                f,
                "[VST3] '{name}' refused the processor state saved in this project"
            ),
        }
    }
}

impl std::error::Error for Vst3Error {}

impl From<ClassIdError> for Vst3Error {
    fn from(error: ClassIdError) -> Self {
        Self::ClassId(error)
    }
}

impl From<ModuleError> for Vst3Error {
    fn from(error: ModuleError) -> Self {
        Self::Module(error)
    }
}

impl From<BusLayoutError> for Vst3Error {
    fn from(error: BusLayoutError) -> Self {
        Self::BusLayout(error)
    }
}

impl From<EditorError> for Vst3Error {
    fn from(error: EditorError) -> Self {
        Self::Editor(error)
    }
}

/// Truncates `text` to at most `max_bytes` UTF-8 bytes, appending `"..."` when
/// shortened so the caller stays within its byte budget without splitting a
/// character.
pub(super) fn truncate_utf8_with_ellipsis(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    if max_bytes < 3 {
        let mut end = max_bytes;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        return text[..end].to_string();
    }
    let mut end = max_bytes - 3;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut truncated = String::with_capacity(end + 3);
    truncated.push_str(&text[..end]);
    truncated.push_str("...");
    truncated
}
