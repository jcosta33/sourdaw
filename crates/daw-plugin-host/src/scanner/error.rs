use super::format::PluginFormat;
use super::limits::{
    MAX_SCANNED_AUDIO_CHANNELS, MAX_SCANNED_BUNDLE_PLUGINS, MAX_SCANNED_PARAMETER_DESCRIPTORS,
    MAX_SCANNED_PARAMETER_METADATA_BYTES, MAX_SCANNED_PARAMETER_NAME_BYTES,
};
use crate::clap_module::ClapModuleError;
use std::path::PathBuf;

/// Which text field of a CLAP parameter a scan refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParameterTextField {
    Name,
    Module,
}

/// What was wrong with a CLAP parameter's text field.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParameterTextDefect {
    NotNullTerminated,
    ExceedsBounds,
    NotUtf8,
    ControlCharacters,
}

/// Why a scan refused a path, a CLAP candidate, or the scan helper's answer.
///
/// `Display` is the reason a scan row or the registry carries to the
/// renderer, so its text is a contract.
#[derive(Debug)]
pub enum ScanError {
    /// The helper reported more plugins in one file than the scan accepts.
    TooManyBundlePlugins { count: usize },
    /// A descriptor named a format other than the candidate's own.
    ForeignDescriptorFormat { format: PluginFormat },
    /// A descriptor answer carried fields only the instance pass reports.
    DescriptorCarriesInstanceFields,
    /// The helper reported more parameters than the scan accepts.
    TooManyParameters { count: usize },
    /// The helper reported a parameter name past the byte cap.
    ParameterNameTooLong,
    /// The helper reported a parameter module past the byte cap.
    ParameterModuleTooLong,
    /// The helper reported more parameter metadata than the scan accepts.
    ParameterMetadataTooLarge,
    /// The helper reported more audio channels than the scan accepts.
    TooManyAudioChannels,
    /// A path component's metadata could not be read.
    CannotInspect {
        path: PathBuf,
        cause: std::io::Error,
    },
    /// A CLAP bundle's name is not UTF-8, or it has none.
    ClapBundleNoUsableName { bundle: PathBuf },
    /// A CLAP directory bundle on a platform that has none.
    ClapDirectoryBundleUnsupported { path: PathBuf },
    /// The dynamic loader refused the CLAP candidate.
    CandidateNotLoaded(libloading::Error),
    /// The CLAP candidate exports no `clap_entry`.
    CandidateNoEntry(libloading::Error),
    /// The CLAP candidate's `clap_entry` is null.
    CandidateNullEntry,
    /// The CLAP candidate's path contains a NUL byte.
    CandidatePathHasNul,
    /// The CLAP candidate's `init` returned false.
    CandidateInitFailed,
    /// The CLAP entry has no `get_factory`.
    EntryNoFactoryLookup,
    /// The CLAP entry returned no plugin factory.
    EntryNoFactory,
    /// The CLAP factory has no `get_plugin_count`.
    FactoryNoPluginCount,
    /// The CLAP factory lists no plugins.
    FactoryEmpty,
    /// The CLAP factory lists more plugins than the scan accepts.
    FactoryPluginCountExceedsBounds,
    /// The CLAP factory has no `get_plugin_descriptor`.
    FactoryNoDescriptorLookup,
    /// The CLAP factory returned a null descriptor.
    FactoryNullDescriptor,
    /// A CLAP descriptor has an empty id.
    DescriptorNoStableId,
    /// A CLAP parameter's name or module is unusable.
    ParameterText {
        field: ParameterTextField,
        defect: ParameterTextDefect,
    },
    /// `clap.params` has no `count`.
    ParametersNoCount,
    /// `clap.params` reports more parameters than the scan accepts.
    ParameterCountExceedsBounds,
    /// `clap.params` has no `get_info`.
    ParametersNoInfo,
    /// `clap.params` returned false for a parameter it counted.
    ParametersIncomplete,
    /// `clap.params` reported a duplicate or invalid id.
    ParameterIdsInvalid,
    /// `clap.params` reported non-finite or disordered bounds.
    ParameterBoundsInvalid,
    /// `clap.params` metadata exceeds the scan's byte cap.
    ParameterMetadataExceedsBounds,
    /// `clap.audio-ports` has no `count`.
    AudioPortsNoCount,
    /// `clap.audio-ports` reports more ports than the scan accepts.
    AudioPortCountExceedsBounds,
    /// `clap.audio-ports` has no `get`.
    AudioPortsNoInfo,
    /// `clap.audio-ports` returned false for a port it counted.
    AudioPortsIncomplete,
    /// `clap.audio-ports` declares more channels than the scan accepts.
    AudioChannelCountExceedsBounds,
    /// The instance pass was asked for no plugin id.
    InstanceNoPluginId,
    /// The descriptor id contains a NUL byte.
    DescriptorIdHasNul,
    /// The CLAP factory has no `create_plugin`.
    FactoryNoCreate,
    /// The CLAP factory returned no instance.
    InstanceNotCreated,
    /// The metadata instance has no `init`.
    InstanceNoInit,
    /// The metadata instance's `init` returned false.
    InstanceInitFailed,
    /// The metadata instance has no `destroy`.
    InstanceNoDestroy,
    /// A live instance still holds an older build of the CLAP bundle.
    SharedBuildOutdated { key: PathBuf },
}

impl std::fmt::Display for ScanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooManyBundlePlugins { count } => write!(
                f,
                "The scan helper reported {count} plugins in one file, more than the {MAX_SCANNED_BUNDLE_PLUGINS} the scan accepts"
            ),
            Self::ForeignDescriptorFormat { format } => write!(
                f,
                "The scan helper's descriptor answer named a format other than {}",
                format.wire_name()
            ),
            Self::TooManyParameters { count } => write!(
                f,
                "The scan helper reported {count} parameters, more than the {MAX_SCANNED_PARAMETER_DESCRIPTORS} the scan accepts"
            ),
            Self::ParameterNameTooLong => write!(
                f,
                "The scan helper reported a parameter name longer than {MAX_SCANNED_PARAMETER_NAME_BYTES} bytes"
            ),
            Self::ParameterModuleTooLong => write!(
                f,
                "The scan helper reported a parameter module longer than {MAX_SCANNED_PARAMETER_NAME_BYTES} bytes"
            ),
            Self::ParameterMetadataTooLarge => write!(
                f,
                "The scan helper reported more than {MAX_SCANNED_PARAMETER_METADATA_BYTES} bytes of parameter metadata"
            ),
            Self::TooManyAudioChannels => write!(
                f,
                "The scan helper reported more than {MAX_SCANNED_AUDIO_CHANNELS} audio channels in one direction"
            ),
            Self::CannotInspect { path, cause } => {
                write!(f, "Cannot inspect {}: {cause}", path.display())
            }
            Self::ClapBundleNoUsableName { bundle } => {
                write!(f, "CLAP bundle has no usable name: {}", bundle.display())
            }
            Self::ClapDirectoryBundleUnsupported { path } => write!(
                f,
                "CLAP directory bundles are not supported on this platform: {}",
                path.display()
            ),
            Self::CandidateNotLoaded(cause) => write!(f, "Cannot load CLAP candidate: {cause}"),
            Self::CandidateNoEntry(cause) => {
                write!(f, "CLAP candidate has no clap_entry: {cause}")
            }
            Self::ParameterText { field, defect } => {
                let field = match field {
                    ParameterTextField::Name => "name",
                    ParameterTextField::Module => "module",
                };
                let defect = match defect {
                    ParameterTextDefect::NotNullTerminated => "is not null terminated",
                    ParameterTextDefect::ExceedsBounds => "exceeds scanner bounds",
                    ParameterTextDefect::NotUtf8 => "is not valid UTF-8",
                    ParameterTextDefect::ControlCharacters => "contains control characters",
                };
                write!(f, "CLAP parameter {field} {defect}")
            }
            Self::DescriptorCarriesInstanceFields => f.write_str("The scan helper's descriptor answer carried parameter or capability data that only the instance inspection may report"),
            Self::FactoryPluginCountExceedsBounds => f.write_str("CLAP bundle plugin count exceeds scanner bounds"),
            Self::ParameterMetadataExceedsBounds => f.write_str("CLAP parameter metadata exceeds scanner bounds"),
            Self::AudioPortsIncomplete => f.write_str("CLAP audio-ports extension returned incomplete port info"),
            Self::AudioChannelCountExceedsBounds => f.write_str("CLAP audio channel count exceeds scanner bounds"),
            Self::InstanceNoPluginId => f.write_str("CLAP instance inspection has no plugin id to instantiate"),
            Self::CandidateNullEntry => f.write_str("CLAP candidate returned a null clap_entry"),
            Self::CandidatePathHasNul => f.write_str("CLAP candidate path contains a null byte"),
            Self::CandidateInitFailed => f.write_str("CLAP candidate initialization failed"),
            Self::EntryNoFactoryLookup => f.write_str("CLAP entry has no factory lookup"),
            Self::EntryNoFactory => f.write_str("CLAP entry returned no plugin factory"),
            Self::FactoryNoPluginCount => f.write_str("CLAP factory has no plugin count"),
            Self::FactoryEmpty => f.write_str("CLAP factory contains no plugins"),
            Self::FactoryNoDescriptorLookup => f.write_str("CLAP factory has no descriptor lookup"),
            Self::FactoryNullDescriptor => f.write_str("CLAP factory returned a null descriptor"),
            Self::DescriptorNoStableId => f.write_str("CLAP descriptor has no stable plugin id"),
            Self::ParametersNoCount => f.write_str("CLAP parameter extension has no count callback"),
            Self::ParameterCountExceedsBounds => f.write_str("CLAP parameter count exceeds scanner bounds"),
            Self::ParametersNoInfo => f.write_str("CLAP parameter extension has no info callback"),
            Self::ParametersIncomplete => f.write_str("CLAP parameter extension returned incomplete metadata"),
            Self::ParameterIdsInvalid => f.write_str("CLAP parameter metadata has duplicate or invalid ids"),
            Self::ParameterBoundsInvalid => f.write_str("CLAP parameter metadata has invalid numeric bounds"),
            Self::AudioPortsNoCount => f.write_str("CLAP audio-ports extension has no count callback"),
            Self::AudioPortCountExceedsBounds => f.write_str("CLAP audio port count exceeds scanner bounds"),
            Self::AudioPortsNoInfo => f.write_str("CLAP audio-ports extension has no info callback"),
            Self::DescriptorIdHasNul => f.write_str("CLAP descriptor id contains a null byte"),
            Self::FactoryNoCreate => f.write_str("CLAP factory has no plugin creation callback"),
            Self::InstanceNotCreated => f.write_str("CLAP factory could not create a metadata instance"),
            Self::InstanceNoInit => f.write_str("CLAP metadata instance has no init callback"),
            Self::InstanceInitFailed => f.write_str("CLAP metadata instance initialization failed"),
            Self::InstanceNoDestroy => f.write_str("CLAP metadata instance has no destroy callback"),
            Self::SharedBuildOutdated { key } => write!(
                f,
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                key.display()
            ),
        }
    }
}

impl std::error::Error for ScanError {}

impl From<ClapModuleError> for ScanError {
    fn from(error: ClapModuleError) -> Self {
        match error {
            ClapModuleError::LibraryPath(error) => error,
            ClapModuleError::Unreadable { module, cause } => Self::CannotInspect {
                path: module,
                cause,
            },
            ClapModuleError::CannotLoad { cause, .. } => Self::CandidateNotLoaded(cause),
            ClapModuleError::NoEntrySymbol { cause, .. } => Self::CandidateNoEntry(cause),
            ClapModuleError::NullEntry { .. } => Self::CandidateNullEntry,
            ClapModuleError::InvalidPath { .. } => Self::CandidatePathHasNul,
            ClapModuleError::InitRefused { .. } => Self::CandidateInitFailed,
            ClapModuleError::SharedBuildOutdated { key } => Self::SharedBuildOutdated { key },
        }
    }
}
