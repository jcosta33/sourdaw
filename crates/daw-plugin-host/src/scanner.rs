use crate::clap_host::create_host_descriptor;
use crate::clap_module::{ClapModule, ClapModuleError};
use crate::pinned_directory::{
    DirectoryIdentity, EntryIdentity, EntryKind, PinRefusal, PinnedDirectory,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::mem;
use std::path::{Path, PathBuf};
use std::time::Instant;

use clap_sys::entry::clap_plugin_entry;
use clap_sys::ext::audio_ports::{
    clap_audio_port_info, clap_plugin_audio_ports, CLAP_EXT_AUDIO_PORTS,
};
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::params::{
    clap_param_info, clap_plugin_params, CLAP_EXT_PARAMS, CLAP_PARAM_IS_AUTOMATABLE,
    CLAP_PARAM_IS_ENUM, CLAP_PARAM_IS_MODULATABLE, CLAP_PARAM_IS_READONLY, CLAP_PARAM_IS_STEPPED,
};
use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
use clap_sys::id::CLAP_INVALID_ID;
use std::ffi::{CStr, CString};

/// How many folders below a scan root the walk descends. The walk keeps every
/// folder it is inside open, with its listing, and recurses once per level, and
/// a relative open has no path-length ceiling to stop it, so a deep enough tree
/// would exhaust the process's descriptors or the thread's stack. Plugin folders
/// nest a few levels.
const MAX_WALK_DEPTH: usize = 32;
const MAX_SCANNED_PARAMETER_DESCRIPTORS: u32 = 256;
const MAX_SCANNED_PARAMETER_NAME_BYTES: usize = 128;
const MAX_SCANNED_PARAMETER_METADATA_BYTES: usize = 32 * 1024;

/// The most plugins one bundle's factory may declare before the scan refuses it.
///
/// `get_plugin_count` is a bundle-supplied `u32` and therefore an untrusted
/// loop bound, like every other count the scanner walks. A bundle claiming
/// four billion plugins would otherwise hold the worker inside a walk until
/// its deadline killed it and report as broken rather than as unusual. Real
/// bundles declare a handful.
///
/// `pub` because the persisted plugin registry multiplies its own row cap by
/// this number (`sourdaw_native::host::plugin_registry_store`). A store that
/// restated it could hold a value below the one the scan enforces, and would
/// then refuse, at every launch, documents this build's own scan wrote.
pub const MAX_SCANNED_BUNDLE_PLUGINS: u32 = 32;

/// The most audio ports, per direction, the scanner will walk on one plugin.
///
/// `clap_plugin_audio_ports::count` is a plugin-supplied `u32`, so it is an
/// untrusted loop bound: a plugin returning `u32::MAX` would otherwise hold the
/// worker inside a four-billion-iteration walk until its deadline killed it, and
/// that plugin would report as broken rather than as unusual. Real plugins
/// declare a handful.
const MAX_SCANNED_AUDIO_PORTS: u32 = 64;

/// The most audio channels, per direction, a scanned port list may sum to.
///
/// Bounds `channel_count` the way the port cap bounds the port count: the sum is
/// what reaches the browse list, and a plugin declaring an absurd channel count
/// on a legal number of ports is describing something no host can route.
const MAX_SCANNED_AUDIO_CHANNELS: u32 = 1024;

/// What one parameter's name and module cost against
/// [`MAX_SCANNED_PARAMETER_METADATA_BYTES`]. One formula for the helper's own
/// running total and for [`validate_scanned_instance`], so the two cannot drift.
fn parameter_metadata_cost(name: &str, module: Option<&str>) -> usize {
    name.len() + module.map_or(0, str::len) + std::mem::size_of::<u32>() + 32
}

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

/// Refuse a descriptor bundle that exceeds the caps the scan helper enforces.
///
/// The helper is the process running the untrusted binary, so its own checks
/// are not evidence about what it sent: the parent re-applies them to the
/// answer before using it. Only the helper's existing caps are mirrored here,
/// and they are read from the constants above rather than restated.
///
/// A descriptor answer also may not carry the instance pass's fields
/// (`parameters`, `parameter_metadata_reason`, `capabilities`). The honest
/// extractors leave all three `None` (`descriptor_metadata`,
/// `first_audio_module_class` and the module-info reader) and the instance
/// pass fills them later, so a descriptor that arrives with them is refused
/// rather than cleared: values the instance pass's caps never saw would
/// otherwise be published when that pass fails, or on a load-time rescan that
/// runs no instance pass.
///
/// Every descriptor's `format` must be the candidate's own wire name. The
/// field is copied into the published row and decides which instance caps and
/// which loader apply, so a helper that answered for another format would
/// escape the caps of the format the file was scanned as.
pub fn validate_scanned_bundle(
    format: PluginFormat,
    bundle: &[ScannedDescriptor],
) -> Result<(), ScanError> {
    if bundle.len() > MAX_SCANNED_BUNDLE_PLUGINS as usize {
        return Err(ScanError::TooManyBundlePlugins {
            count: bundle.len(),
        });
    }
    if bundle
        .iter()
        .any(|descriptor| descriptor.format != format.wire_name())
    {
        return Err(ScanError::ForeignDescriptorFormat { format });
    }
    let carries_instance_fields = |descriptor: &ScannedDescriptor| {
        descriptor.parameters.is_some()
            || descriptor.parameter_metadata_reason.is_some()
            || descriptor.capabilities.is_some()
    };
    if bundle.iter().any(carries_instance_fields) {
        return Err(ScanError::DescriptorCarriesInstanceFields);
    }
    Ok(())
}

/// Refuse an instance answer that exceeds the caps the scan helper enforces.
///
/// Only CLAP's extraction enforces parameter and audio-channel caps; VST3's
/// extraction bounds none of them, so a VST3 answer is not held to numbers its
/// helper never applied.
pub fn validate_scanned_instance(
    format: PluginFormat,
    instance: &ScannedInstance,
) -> Result<(), ScanError> {
    if format != PluginFormat::Clap {
        return Ok(());
    }
    if instance.parameters.len() > MAX_SCANNED_PARAMETER_DESCRIPTORS as usize {
        return Err(ScanError::TooManyParameters {
            count: instance.parameters.len(),
        });
    }
    let mut metadata_bytes = 0usize;
    for parameter in &instance.parameters {
        if parameter.name.len() > MAX_SCANNED_PARAMETER_NAME_BYTES {
            return Err(ScanError::ParameterNameTooLong);
        }
        let module = parameter.module.as_deref();
        if module.is_some_and(|module| module.len() > MAX_SCANNED_PARAMETER_NAME_BYTES) {
            return Err(ScanError::ParameterModuleTooLong);
        }
        metadata_bytes =
            metadata_bytes.saturating_add(parameter_metadata_cost(&parameter.name, module));
    }
    if metadata_bytes > MAX_SCANNED_PARAMETER_METADATA_BYTES {
        return Err(ScanError::ParameterMetadataTooLarge);
    }
    if let Some(channels) = instance.capabilities.audio_channels {
        if channels.inputs > MAX_SCANNED_AUDIO_CHANNELS
            || channels.outputs > MAX_SCANNED_AUDIO_CHANNELS
        {
            return Err(ScanError::TooManyAudioChannels);
        }
    }
    Ok(())
}

pub const PARAMETER_METADATA_UNAVAILABLE_REASON: &str =
    "The scanner could not safely complete external parameter inspection.";

/// Why a plugin's reported port counts and editor support are unqueried
/// defaults rather than facts the scanner read from the plugin.
///
/// Recorded whenever the bounded worker did not inspect a live instance at all
/// — it failed, it ran out of the scan's deadline, or the caller only needed the
/// descriptor. Zeros with this reason attached are a stated absence of
/// knowledge; zeros without it would be a claim.
pub const CAPABILITY_METADATA_UNAVAILABLE_REASON: &str =
    "The scanner did not inspect this plugin's capability extensions, so its port counts and editor support are unqueried defaults.";

/// Why a plugin the scanner *did* inspect still reports no audio ports.
///
/// `clap.audio-ports` is the only way a CLAP plugin declares audio ports, so a
/// plugin that does not implement it has none — a note effect, for instance.
/// Zero is the truthful answer here, and this says why it is an answer rather
/// than a gap.
///
/// It qualifies the port counts alone. An instance was inspected to learn this,
/// so `has_custom_ui` alongside it is that instance's own answer about
/// `clap.gui` — a queried fact, not a default.
pub const AUDIO_PORTS_EXTENSION_ABSENT_REASON: &str =
    "This plugin does not implement clap.audio-ports, so it declares no audio ports.";

/// Why a plugin the scanner *did* inspect still reports no editor.
///
/// The bounded worker asks a plugin only what it can ask without a window.
/// Where a format's sole editor query is itself an editor call — one that must
/// run on the shell's UI thread against a real window host — the worker has
/// neither, and the runtime host asks the plugin when it loads instead. The
/// default beside this reason is "not asked", and a caller that reads it as "no
/// editor" hides an editor the host can open.
///
/// It qualifies editor support alone. The port counts beside it are the
/// inspected instance's own answers.
pub const EDITOR_SUPPORT_UNQUERIED_REASON: &str =
    "The scanner did not ask this plugin whether it offers an editor; the host asks the plugin itself when it loads.";

/// Metadata extracted from a single plugin bundle on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedPlugin {
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub format: String,
    pub category: String,
    pub path: String,
    pub version: String,
    /// The identity the plugin's own descriptor claims — stable across installs
    /// and versions, unlike `id`, which is a hash of the current file path. Each
    /// format has one: CLAP's reverse-DNS plugin id, VST3's class CID. Empty
    /// when the scan of this file yielded no usable descriptor.
    pub descriptor_id: String,
    /// Total audio channels across the plugin's input ports, as the plugin's own
    /// `clap.audio-ports` extension declared them during the scan. Zero when the
    /// scanner could not ask or the plugin declares no input ports;
    /// `capability_metadata_reason` says which.
    pub num_inputs: u32,
    /// Total audio channels across the plugin's output ports. Same provenance
    /// and same caveat as `num_inputs`.
    pub num_outputs: u32,
    pub num_parameters: u32,
    /// Whether the inspected instance answered that it offers its own editor.
    /// False is an answer only when no `capability_metadata_reason` covering
    /// this field is present; with one it means "not asked", not "no editor".
    pub has_custom_ui: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// Present when any of `num_inputs`, `num_outputs`, or `has_custom_ui` is a
    /// default rather than a queried fact. Absent means every one of them is a
    /// queried fact.
    ///
    /// The reason says which fields it covers, and it is not always all three.
    /// [`CAPABILITY_METADATA_UNAVAILABLE_REASON`] covers all of them: no
    /// inspection ran. [`AUDIO_PORTS_EXTENSION_ABSENT_REASON`] covers the two
    /// port counts only — an instance was inspected and `has_custom_ui` is that
    /// instance's answer, a queried fact standing beside two defaults.
    /// [`EDITOR_SUPPORT_UNQUERIED_REASON`] is its mirror: the port counts are
    /// the instance's answers and `has_custom_ui` is the default. Read the
    /// reason, not just its presence, before calling a field unmeasured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_metadata_reason: Option<String>,
}

/// Audio channel counts a plugin declared through `clap.audio-ports`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ScannedAudioChannelCounts {
    pub inputs: u32,
    pub outputs: u32,
}

/// What one live-but-unactivated CLAP instance told the bounded scan worker
/// about itself.
///
/// One instance answers all of it. The worker already created, initialized and
/// destroyed an instance to read the parameter contract; asking the same
/// instance for its audio ports and its editor extension adds no process, no
/// activation, and no second load — and crash isolation already covers a plugin
/// that misbehaves while being asked.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ScannedInstance {
    pub parameters: Vec<ScannedParameterDescriptor>,
    pub capabilities: ScannedInstanceCapabilities,
}

/// The capability facts a scanned instance reported.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct ScannedInstanceCapabilities {
    /// `None` when the plugin does not implement `clap.audio-ports`. Not the
    /// same as `Some(zero, zero)`, which is a plugin that implements the
    /// extension and declares no ports through it.
    pub audio_channels: Option<ScannedAudioChannelCounts>,
    /// `Some(answer)` when the inspected instance answered the editor
    /// question. For CLAP that question is whether `clap.gui` is present, and
    /// absence is itself an answer: a plugin without that extension has no
    /// plugin-provided editor.
    ///
    /// `None` when the scanner did not ask. VST3's only editor query is
    /// `createView`, an editor call that must run on the shell's UI thread
    /// against a real window host, and the bounded worker has neither; the
    /// runtime host asks at load instead. `None` is what keeps that silence
    /// distinguishable from a `Some(false)`, so it may never be filled in with
    /// a placeholder.
    pub has_custom_ui: Option<bool>,
}

/// A bounded, scan-time CLAP parameter contract. Values are descriptor facts only:
/// units, step sizes, and enum choices are not part of `clap_param_info` and stay
/// unavailable to consumers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScannedParameterDescriptor {
    pub id: u32,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    pub min_value: f64,
    pub max_value: f64,
    pub default_value: f64,
    pub is_automatable: bool,
    pub is_modulatable: bool,
    pub is_stepped: bool,
    pub is_enum: bool,
}

/// What a CLAP plugin's own descriptor says about it.
///
/// Read once per plugin during the scan. Everything here is free — the
/// descriptor is already in hand — which is the point: it used to be read,
/// partly used, and thrown away, and then read a second time by the caller that
/// wanted the id.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClapDescriptorMetadata {
    /// The plugin's own display name, as its descriptor declares it. The name
    /// a bundle's plugins are told apart by in the browser — a file stem names
    /// the bundle, not the plugin.
    pub name: String,
    pub vendor: String,
    pub id: String,
    pub version: String,
    pub features: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// What the instance-inspection worker read from the plugin's capability
    /// extensions, or `None` when that inspection did not run. `None` is what
    /// makes an unqueried default distinguishable from a queried zero, so it may
    /// never be filled in with a placeholder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ScannedInstanceCapabilities>,
}

/// One plugin's descriptor facts, in the vocabulary the scan speaks rather than
/// any one format's.
///
/// This is what a per-format extractor produces and what [`scanned_plugin`]
/// consumes, so adding a format adds an extractor and nothing else: the walk,
/// the worker protocol, the registry and the DTO are already written in these
/// terms. CLAP is the only extractor today — see
/// [`ClapDescriptorMetadata::into_scanned_descriptor`].
///
/// It crosses the scan worker's process boundary, so it is the wire type too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScannedDescriptor {
    /// The format whose extractor produced this. Carried rather than inferred:
    /// the wire name a scan publishes must be the one the extractor that read
    /// the file claims, not one the consumer guessed from an extension.
    pub format: String,
    /// The plugin's own display name, when the format's descriptor carries one
    /// worth showing. `None` falls back to the file stem — which is the right
    /// name for a format that does not declare one, and the wrong one for the
    /// second plugin in a multi-plugin bundle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub vendor: String,
    /// Move-survivable identity from the plugin's own descriptor — CLAP's
    /// reverse-DNS id, VST3's class CID. Empty when the format has no such id or
    /// the descriptor did not carry one.
    pub descriptor_id: String,
    pub version: String,
    /// The category string the plugin browser routes on. Derived by the
    /// extractor, because only it knows how its format declares this.
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// What the instance-inspection worker read from the plugin's capability
    /// extensions, or `None` when that inspection did not run. `None` is what
    /// makes an unqueried default distinguishable from a queried zero, so it may
    /// never be filled in with a placeholder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ScannedInstanceCapabilities>,
}

impl ClapDescriptorMetadata {
    /// The CLAP extractor's half of the seam: CLAP descriptor facts rendered in
    /// the scan's own vocabulary.
    pub fn into_scanned_descriptor(self) -> ScannedDescriptor {
        let name = if self.name.is_empty() {
            None
        } else {
            Some(self.name)
        };
        ScannedDescriptor {
            format: PluginFormat::Clap.wire_name().to_string(),
            name,
            category: category_from_clap_features(&self.features),
            vendor: self.vendor,
            descriptor_id: self.id,
            version: self.version,
            parameters: self.parameters,
            parameter_metadata_reason: self.parameter_metadata_reason,
            capabilities: self.capabilities,
        }
    }
}

/// Map a CLAP feature list onto the category string the UI routes on.
///
/// Routing is the reason this exists: the plugin browser sends anything
/// categorised `instrument` down a different path from an effect, so reporting
/// every plugin as an effect puts instruments in the wrong place.
///
/// `instrument` wins over any co-listed effect feature, because a plugin that
/// both synthesises and processes is an instrument as far as routing goes. The
/// synthesizer/sampler/drum sub-features are accepted on their own: the spec
/// lists `instrument` as the primary category, but plugins in the wild ship the
/// sub-feature alone. Anything unrecognised stays `effect`, which is the answer
/// the previous hardcode gave, so no existing behaviour changes.
pub fn category_from_clap_features(features: &[String]) -> String {
    let has = |needle: &str| features.iter().any(|feature| feature == needle);

    if has("instrument")
        || has("synthesizer")
        || has("sampler")
        || has("drum")
        || has("drum-machine")
    {
        return "instrument".to_string();
    }
    if has("note-effect") || has("note-detector") {
        return "note-effect".to_string();
    }
    if has("analyzer") {
        return "analyzer".to_string();
    }
    "effect".to_string()
}

/// Aggregate result from scanning one or more directories.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanResult {
    pub plugins: Vec<ScannedPlugin>,
    /// What went wrong: a root that could not be read, a candidate the worker
    /// failed on, a safety limit hit. A non-empty list is a scan the user has a
    /// problem with, and every consumer renders it as one.
    pub errors: Vec<String>,
    /// What the scan wants the user to know about a healthy run.
    ///
    /// Format refusals live here and not in `errors`. Sourdaw scans the roots
    /// of every format it recognises, so a user who owns a single plugin in a
    /// refused format gets that refusal on every scan — as an error it would
    /// make a completely successful scan render red forever and permanently
    /// withhold the success badge, which teaches the user to ignore the channel
    /// that reports real failures.
    pub notices: Vec<String>,
    pub scan_duration_ms: u64,
    /// Binaries the scan will not spawn a helper for again until an explicit
    /// retry names them (see `retry_quarantined` on the scan command).
    ///
    /// A candidate lands here when its scan helper exited unsuccessfully or
    /// ran past its bound — process-level evidence the binary itself is
    /// unsafe to keep re-running, not a data-level refusal such as a
    /// malformed response. The record persists in the registry document, so a
    /// quarantined binary is named on every scan response, not just the one
    /// that caught the crash (#2911).
    pub quarantined: Vec<QuarantinedPlugin>,
    /// Whether the walk reached every candidate under every authorized root.
    ///
    /// `false` narrows what the rest of this result claims: `plugins` is then
    /// the plugins under `scanned_paths` and says nothing about the roots the
    /// walk never got to.
    pub complete: bool,
    /// The candidate paths this walk reached, whether or not each yielded a
    /// plugin.
    ///
    /// The result is authoritative for exactly these paths, which is the rule
    /// the registry applies to its own rows on an incomplete walk: a row under
    /// a path the walk never reached survives. A caller holding an older list
    /// needs the same rule, and cannot derive it from `plugins` alone — a
    /// candidate that was reached and failed is absent from `plugins` too.
    pub scanned_paths: Vec<String>,
}

/// A plugin binary quarantined after its scan helper crashed or timed out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuarantinedPlugin {
    pub path: String,
    /// The process-level failure that triggered quarantine, verbatim from the
    /// scan helper.
    pub reason: String,
    pub quarantined_at_ms: u64,
}

// ── Helpers ─────────────────────────────────────────────────────────────

/// The sixteen hex digits of a SHA-256 digest's first eight bytes, read
/// big-endian.
fn hex_id_from_digest(digest: [u8; 32]) -> String {
    let [b0, b1, b2, b3, b4, b5, b6, b7, ..] = digest;
    format!(
        "{:016x}",
        u64::from_be_bytes([b0, b1, b2, b3, b4, b5, b6, b7])
    )
}

/// Compute a stable, version-independent ID for a plugin path.
/// Uses the first 8 bytes of SHA-256 of the canonical path string.
/// Safe to persist in project files — deterministic across Rust versions and builds.
pub fn stable_id(path: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    hex_id_from_digest(hasher.finalize().into())
}

/// Why Sourdaw will not load a plugin of a format it recognises.
///
/// Each one names the format and the actual reason, because "unsupported" sends
/// a user looking for a setting to turn on. The reasons themselves are decided
/// in `.agents/decisions/0031-native-plugin-format-strategy.md`; this is the
/// single place they are worded, so the scanner and `load_plugin` cannot drift
/// into telling a user two different stories about the same file.
pub const VST2_REFUSAL: &str = "VST2 plugins are not loaded and never will be: Steinberg stopped issuing the VST2 licence agreement in October 2018, so no host written since can ship VST2 support. Use the CLAP or VST3 build of this plugin if its vendor offers one.";
pub const AUDIO_UNIT_REFUSAL: &str = "Audio Unit plugins are not loaded: Audio Units are macOS-only, and Sourdaw hosts the cross-platform formats instead. Use the CLAP or VST3 build of this plugin if its vendor offers one.";

/// A plugin format Sourdaw recognises on disk.
///
/// Recognising a format is not the same as hosting it: what Sourdaw can *do*
/// with each one is [`PluginFormat::scan_support`], and that is the single
/// place the answer is decided. Nothing outside this file compares a format
/// string against a literal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PluginFormat {
    Clap,
    Vst3,
    Vst2,
    AudioUnit,
}

/// What the scan can do with a recognised format.
///
/// The registry entry, in the only shape the walk needs: either a descriptor
/// extractor exists for this format and the file is a candidate, or none does
/// and the user is owed the reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormatScanSupport {
    /// A descriptor extractor is registered. The walk collects the file.
    Extractor,
    /// No extractor is registered for this format. The walk reports this reason
    /// instead, once per format — see [`ScanResult::notices`].
    NoExtractor(&'static str),
}

impl PluginFormat {
    /// Every format `detect_format` can produce.
    ///
    /// Lets a caller drive a check over the whole registry rather than over the
    /// formats it happened to think of. `every_recognised_format_is_listed`
    /// matches exhaustively, so adding a variant without adding it here does
    /// not compile.
    pub const ALL: [Self; 4] = [Self::Clap, Self::Vst3, Self::Vst2, Self::AudioUnit];

    /// The wire name. Crosses the worker protocol, the registry file, and the
    /// scan DTO, so it is a contract: never rename an arm's string.
    pub fn wire_name(self) -> &'static str {
        match self {
            Self::Clap => "clap",
            Self::Vst3 => "vst3",
            Self::Vst2 => "vst2",
            Self::AudioUnit => "au",
        }
    }

    /// The format a wire name denotes, or `None` for a name Sourdaw does not
    /// recognise at all.
    pub fn from_wire_name(name: &str) -> Option<Self> {
        match name {
            "clap" => Some(Self::Clap),
            "vst3" => Some(Self::Vst3),
            "vst2" => Some(Self::Vst2),
            "au" => Some(Self::AudioUnit),
            _ => None,
        }
    }

    /// Whether the scan has a descriptor extractor for this format, and the
    /// reason to give the user when it has not.
    ///
    /// The reasons are decided in
    /// `.agents/decisions/0031-native-plugin-format-strategy.md` and worded in
    /// the constants above, so the scanner and `load_plugin` cannot drift into
    /// telling a user two different stories about the same file.
    pub fn scan_support(self) -> FormatScanSupport {
        match self {
            Self::Clap => FormatScanSupport::Extractor,
            Self::Vst3 => FormatScanSupport::Extractor,
            Self::Vst2 => FormatScanSupport::NoExtractor(VST2_REFUSAL),
            Self::AudioUnit => FormatScanSupport::NoExtractor(AUDIO_UNIT_REFUSAL),
        }
    }
}

/// The refusal for a recognised format Sourdaw does not load, or `None` for one
/// it does.
///
/// The wire-name view of [`PluginFormat::scan_support`], for callers holding a
/// persisted format string rather than the enum. An unrecognised name yields
/// `None` — the caller decides what an unknown format means, and `load_plugin`
/// says so by name.
pub fn unsupported_format_refusal(format: &str) -> Option<&'static str> {
    match PluginFormat::from_wire_name(format)?.scan_support() {
        FormatScanSupport::NoExtractor(refusal) => Some(refusal),
        FormatScanSupport::Extractor => None,
    }
}

/// Which plugin format a path's shape says it is.
///
/// The formats Sourdaw refuses are recognised here rather than ignored, so the
/// walk can say *why* it passed a file over. A user whose plugin folder is full
/// of VST3 bundles and who sees an empty plugin list has been told nothing.
fn detect_format(path: &Path, is_dir: bool) -> Option<PluginFormat> {
    detect_format_on(path, is_dir, SINGLE_FILE_VST3_IS_A_MODULE)
}

/// Whether a regular file named `X.vst3` is a VST3 module on this platform.
///
/// Windows only. Before VST 3.6.10 a Windows plug-in was a single DLL named
/// `X.vst3`; the format has deprecated that shape in favour of the bundle, but
/// the SDK's own Windows host module still loads it ("old definition without
/// package") and vendors still install it. A `.vst3` was never a single file on
/// macOS or Linux, so there a regular file of that name is not a plugin.
const SINGLE_FILE_VST3_IS_A_MODULE: bool = cfg!(target_os = "windows");

/// [`detect_format`] with the platform's single-file rule passed in, so the
/// rule for every platform is exercised wherever the tests run.
fn detect_format_on(
    path: &Path,
    is_dir: bool,
    single_file_vst3_is_a_module: bool,
) -> Option<PluginFormat> {
    // Bundle extensions compare ASCII-case-insensitively: Windows and default
    // macOS volumes are case-insensitive, and a vendor or user rename can
    // leave `Foo.VST3` on disk.
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match (ext.as_str(), is_dir) {
        ("vst3", true) => Some(PluginFormat::Vst3),
        ("vst3", false) if single_file_vst3_is_a_module => Some(PluginFormat::Vst3),
        ("clap", false) | ("clap", true) => Some(PluginFormat::Clap),
        ("component", true) => Some(PluginFormat::AudioUnit),
        // A `.vst` *directory*: the bundle shape VST2 ships in on macOS and
        // Linux, recognised so a bundle misplaced into an authorized root is
        // refused by name rather than passed over in silence.
        //
        // Windows VST2 ships as a bare `.dll`, and that extension is
        // deliberately not recognised here. A bare `.dll` says nothing about
        // what it is without loading it, and the walk meets far more of them
        // that are not plugins: the vendor support and runtime libraries inside
        // the Windows VST3 and CLAP default roots, and whatever a folder the
        // user granted in plugin settings happens to hold. Telling a user that
        // a vendor's runtime DLL is a VST2 plugin Sourdaw will never load is a
        // fabricated claim about a file that is not a plugin at all.
        ("vst", true) => Some(PluginFormat::Vst2),
        _ => None,
    }
}

fn plugin_name_from_path(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Unknown".to_string())
}

// ── Directory scanning ──────────────────────────────────────────────────

/// One file the walk recognised, and the format it was recognised as.
///
/// The format travels with the path because the caller has to route the file to
/// that format's extractor. Ordered by path first so the caller's `sort`/`dedup`
/// keeps the order it always had — a path is recognised as exactly one format,
/// so the second field never decides a comparison.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ScanCandidate {
    pub path: PathBuf,
    pub format: PluginFormat,
    pub parent_identity: DirectoryIdentity,
    pub entry_kind: EntryKind,
    pub entry_identity: EntryIdentity,
}

impl ScanCandidate {
    /// Re-open this candidate's parent directory without following links,
    /// confirming it still has the authorized `parent_identity`, and verify
    /// that the candidate entry itself is still a non-link of the same kind
    /// and identity observed during the walk.
    ///
    /// Keeping the returned [`PinnedDirectory`] alive pins the parent
    /// directory handle across the subsequent read/helper step.
    pub fn bind(&self) -> Result<PinnedDirectory, PinRefusal> {
        let parent = self.path.parent().ok_or(PinRefusal::NotCanonical)?;
        let name = self.path.file_name().ok_or(PinRefusal::NotCanonical)?;
        let pinned_parent = PinnedDirectory::open_with_identity(parent, self.parent_identity)?;
        pinned_parent.verify_entry(name, self.entry_kind, self.entry_identity)?;
        Ok(pinned_parent)
    }
}

/// Scan walk error collector that caps stored error rows at production time so
/// formatting and allocation stop once `limit` is reached while omitted rows
/// remain counted accurately.
#[derive(Debug)]
pub struct BoundedScanErrors {
    limit: usize,
    reported: Vec<String>,
    omitted: usize,
}

impl BoundedScanErrors {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            reported: Vec::new(),
            omitted: 0,
        }
    }

    pub fn push(&mut self, row: impl FnOnce() -> String) {
        if self.reported.len() >= self.limit {
            self.omitted = self.omitted.saturating_add(1);
            return;
        }
        self.reported.push(row());
    }

    pub fn reported(&self) -> &[String] {
        &self.reported
    }

    pub fn omitted(&self) -> usize {
        self.omitted
    }

    pub fn is_empty(&self) -> bool {
        self.reported.is_empty() && self.omitted == 0
    }

    pub fn into_parts(self) -> (Vec<String>, usize) {
        (self.reported, self.omitted)
    }
}

/// The bounded walk over `dir`, which must be canonical: a root reached
/// through a link is refused, and on Windows a spelling other than the
/// canonical one is refused as moved.
#[cfg(test)]
fn scan_directory(
    dir: &Path,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut Vec<String>,
    notices: &mut Vec<String>,
) {
    let root = match PinnedDirectory::open(dir) {
        Ok(root) => root,
        Err(refusal) => {
            errors.push(open_refusal_row(dir, &refusal));
            return;
        }
    };
    let mut bounded_errors = BoundedScanErrors::new(usize::MAX);
    let deadline = Instant::now() + std::time::Duration::from_secs(5);
    let _ = scan_directory_bounded(
        &root,
        candidates,
        &mut bounded_errors,
        notices,
        (usize::MAX, deadline),
    );
    errors.extend(bounded_errors.into_parts().0);
}

/// Walk one authorized root, collecting loadable candidates.
///
/// The walk lists each directory from the handle it holds and descends only
/// through children opened relative to it, never by name, so it reaches only
/// what was under the root when the root was opened. A link is reported and
/// skipped wherever it sits.
///
/// `errors` and `notices` are two channels because they mean two different
/// things to the user: something failed, versus something the scan wants them to
/// know. A recognised-but-unloadable format is the second — see
/// [`ScanResult::notices`] — and routing it through `errors` makes an entirely
/// healthy scan report as broken.
pub fn scan_directory_bounded(
    dir: &PinnedDirectory,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut BoundedScanErrors,
    notices: &mut Vec<String>,
    budget: (usize, Instant),
) -> bool {
    walk_folder(dir, 0, candidates, errors, notices, budget)
}

/// One folder of [`scan_directory_bounded`]'s walk, `depth` levels below its root.
fn walk_folder(
    dir: &PinnedDirectory,
    depth: usize,
    candidates: &mut Vec<ScanCandidate>,
    errors: &mut BoundedScanErrors,
    notices: &mut Vec<String>,
    budget: (usize, Instant),
) -> bool {
    if candidates.len() >= budget.0 || Instant::now() >= budget.1 {
        return false;
    }
    let parent_identity = match dir.identity() {
        Ok(identity) => identity,
        Err(e) => {
            errors.push(|| format!("Cannot inspect {}: {}", dir.path().display(), e));
            return true;
        }
    };
    let entries = match dir.entries() {
        Ok(entries) => entries,
        Err(e) => {
            errors.push(|| format!("Cannot read {}: {}", dir.path().display(), e));
            return true;
        }
    };

    for entry in entries {
        if candidates.len() >= budget.0 || Instant::now() >= budget.1 {
            return false;
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                errors.push(|| format!("Cannot read {}: {}", dir.path().display(), e));
                break;
            }
        };
        let entry_path = dir.path().join(&entry.name);
        let kind = match &entry.kind {
            Ok(kind) => *kind,
            Err(e) => {
                errors.push(|| format!("Cannot inspect {}: {}", entry_path.display(), e));
                continue;
            }
        };
        if kind == EntryKind::Link {
            errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Link));
            continue;
        }

        let is_dir = kind == EntryKind::Directory;

        if let Some(format) = detect_format(&entry_path, is_dir) {
            match format.scan_support() {
                // No extractor is registered for this format, so there is
                // nothing to ask the file. Say why, once per format and not once
                // per bundle: a user with two hundred VST3 plugins needs the
                // reason, not two hundred copies of it, and this list is shown to
                // them verbatim.
                FormatScanSupport::NoExtractor(refusal) => {
                    if !notices.iter().any(|notice| notice == refusal) {
                        notices.push(refusal.to_string());
                    }
                    continue;
                }
                FormatScanSupport::Extractor => match dir.inspect_entry(&entry.name) {
                    Err(refusal) => {
                        errors.push(|| open_refusal_row(&entry_path, &refusal));
                        continue;
                    }
                    Ok((EntryKind::Link, _)) => {
                        errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Link));
                        continue;
                    }
                    Ok((actual_kind, _)) if actual_kind != kind => {
                        errors.push(|| open_refusal_row(&entry_path, &PinRefusal::Moved));
                        continue;
                    }
                    Ok((entry_kind, entry_identity)) => candidates.push(ScanCandidate {
                        path: entry_path,
                        format,
                        parent_identity,
                        entry_kind,
                        entry_identity,
                    }),
                },
            }
            continue;
        }
        if !is_dir {
            continue;
        }
        if depth == MAX_WALK_DEPTH {
            errors.push(|| {
                format!(
                    "Skipping plugin folder nested deeper than {MAX_WALK_DEPTH} levels: {}",
                    entry_path.display()
                )
            });
            continue;
        }
        let child = match dir.open_child(&entry) {
            Ok(child) => child,
            Err(refusal) => {
                errors.push(|| open_refusal_row(&entry_path, &refusal));
                continue;
            }
        };
        if !walk_folder(&child, depth + 1, candidates, errors, notices, budget) {
            return false;
        }
    }
    true
}

/// The walk's row for a directory it would not open. A folder the OS refuses
/// to open is one the walk cannot read, and says so as a listing failure does.
pub fn open_refusal_row(path: &Path, refusal: &PinRefusal) -> String {
    match refusal {
        PinRefusal::Link => format!("Skipping symlinked plugin path: {}", path.display()),
        PinRefusal::Io(error) => format!("Cannot read {}: {error}", path.display()),
        refusal => format!("Cannot open {}: {refusal}", path.display()),
    }
}

/// Why at least one of this plugin's capability fields is not a queried fact,
/// or `None` when every one of them is.
///
/// Three distinguishable absences, and no two of them are the same claim: the
/// scanner never inspected the plugin, or it inspected one and the plugin
/// declares no audio ports, or it inspected one and could not ask the editor
/// question. Each of the last two leaves the other fields facts, so the reason a
/// caller reads decides which fields it qualifies.
fn capability_metadata_reason(
    capabilities: Option<&ScannedInstanceCapabilities>,
) -> Option<&'static str> {
    match capabilities {
        None => Some(CAPABILITY_METADATA_UNAVAILABLE_REASON),
        Some(capabilities) if capabilities.audio_channels.is_none() => {
            Some(AUDIO_PORTS_EXTENSION_ABSENT_REASON)
        }
        Some(capabilities) if capabilities.has_custom_ui.is_none() => {
            Some(EDITOR_SUPPORT_UNQUERIED_REASON)
        }
        Some(_) => None,
    }
}

/// The scan DTO for one plugin, from whichever format's extractor read it.
///
/// Takes the neutral descriptor, so nothing here knows which format produced
/// it: `format` and `category` are the extractor's answers, carried through.
pub fn scanned_plugin(path: &Path, descriptor: ScannedDescriptor) -> ScannedPlugin {
    scanned_plugin_with_id(path, descriptor, stable_id(path))
}

/// The scan DTOs for every plugin one bundle declares, in factory order.
///
/// CLAP's factory is count/index shaped and a bundle may declare many plugins
/// behind one file; registering only the first hides the rest. The first
/// plugin keeps [`stable_id`] of the path alone — the id every already-saved
/// project recorded for a single-plugin bundle, so nothing that resolves today
/// stops resolving — and each sibling is keyed by its own descriptor id,
/// because two plugins in one file cannot share one registry key.
pub fn scanned_bundle_plugins(path: &Path, bundle: Vec<ScannedDescriptor>) -> Vec<ScannedPlugin> {
    bundle
        .into_iter()
        .enumerate()
        .map(|(position, descriptor)| {
            let id = if position == 0 {
                stable_id(path)
            } else {
                bundle_sibling_id(path, &descriptor.descriptor_id)
            };
            scanned_plugin_with_id(path, descriptor, id)
        })
        .collect()
}

/// A registry id for a bundle sibling: the path identity folded with the
/// plugin's own descriptor id, so each plugin a multi-plugin bundle declares
/// resolves independently of the file it shipped in.
pub fn bundle_sibling_id(path: &Path, descriptor_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    // The separator is the NUL byte, which cannot appear in a path on any
    // supported platform, so no (path, id) pair can collide with a different
    // pair's concatenation.
    hasher.update([0]);
    hasher.update(descriptor_id.as_bytes());
    hex_id_from_digest(hasher.finalize().into())
}

/// [`scanned_plugin`] with the id the caller already decided, so the one-plugin
/// and the whole-bundle shapes cannot drift apart.
fn scanned_plugin_with_id(path: &Path, descriptor: ScannedDescriptor, id: String) -> ScannedPlugin {
    let capabilities = descriptor.capabilities;
    // Flattened here and nowhere else: `num_inputs`/`num_outputs`/`has_custom_ui`
    // are a flat wire contract, and the moment they are read apart from
    // `capability_metadata_reason` a default becomes indistinguishable from a
    // fact. They used to be hardcoded zeros presented as fact.
    let audio_channels = capabilities.and_then(|capabilities| capabilities.audio_channels);

    ScannedPlugin {
        id,
        name: descriptor
            .name
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| plugin_name_from_path(path)),
        vendor: descriptor.vendor,
        format: descriptor.format,
        category: descriptor.category,
        path: path.to_string_lossy().into_owned(),
        version: descriptor.version,
        descriptor_id: descriptor.descriptor_id,
        num_inputs: audio_channels.map_or(0, |channels| channels.inputs),
        num_outputs: audio_channels.map_or(0, |channels| channels.outputs),
        num_parameters: descriptor
            .parameters
            .as_ref()
            .map_or(0, |parameters| parameters.len() as u32),
        has_custom_ui: capabilities
            .and_then(|capabilities| capabilities.has_custom_ui)
            .unwrap_or(false),
        parameters: descriptor.parameters,
        parameter_metadata_reason: descriptor.parameter_metadata_reason,
        capability_metadata_reason: capability_metadata_reason(capabilities.as_ref())
            .map(str::to_string),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn unique_temp_scan_root(test_name: &str) -> PathBuf {
        let unique_suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock should be after unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "sourdaw-{test_name}-{}-{unique_suffix}",
            std::process::id()
        ))
    }

    /// A link to a directory, in each platform's ordinary form: a symlink on
    /// unix, a junction on Windows (made without the symlink privilege).
    fn link_directory(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).expect("directory symlink created");
        #[cfg(windows)]
        {
            // `mklink` takes the drive spelling, not the verbatim one.
            let plain = |path: &Path| {
                PathBuf::from(
                    path.to_string_lossy()
                        .trim_start_matches(r"\\?\")
                        .to_string(),
                )
            };
            let status = std::process::Command::new("cmd")
                .arg("/C")
                .arg("mklink")
                .arg("/J")
                .arg(plain(link))
                .arg(plain(target))
                .status()
                .expect("cmd runs");
            assert!(status.success(), "junction {} created", link.display());
        }
    }

    /// A canonical temp tree holding `root/Vendor/Kept.clap` and, beside the
    /// root, `outside/Planted.clap`. Canonical because the walk refuses a
    /// root reached through any link, and macOS's temp folder sits under one.
    fn kept_and_planted_tree(test_name: &str) -> PathBuf {
        let temp_root = unique_temp_scan_root(test_name);
        fs::create_dir_all(temp_root.join("root").join("Vendor")).expect("root created");
        fs::create_dir_all(temp_root.join("outside")).expect("outside created");
        let temp_root = fs::canonicalize(&temp_root).expect("temp tree resolves");
        fs::write(
            temp_root.join("root").join("Vendor").join("Kept.clap"),
            b"kept",
        )
        .expect("kept fixture written");
        fs::write(temp_root.join("outside").join("Planted.clap"), b"planted")
            .expect("planted fixture written");
        temp_root
    }

    /// A test root as the walk must be handed it. macOS's temp folder sits
    /// under a link, and Windows compares the opened folder's own spelling.
    fn canonical(root: &Path) -> PathBuf {
        fs::canonicalize(root).expect("test root resolves")
    }

    fn walk(root: &PinnedDirectory) -> (Vec<String>, Vec<String>) {
        let mut candidates = Vec::new();
        let mut errors = BoundedScanErrors::new(usize::MAX);
        let mut notices = Vec::new();
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        let _ = scan_directory_bounded(
            root,
            &mut candidates,
            &mut errors,
            &mut notices,
            (usize::MAX, deadline),
        );
        let names = candidates
            .iter()
            .filter_map(|candidate| candidate.path.file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect();
        (names, errors.into_parts().0)
    }

    #[test]
    fn bounded_scan_errors_caps_stored_rows_and_skips_formatting_past_limit() {
        let mut errors = BoundedScanErrors::new(2);
        let mut formatted = 0usize;

        for index in 0..5 {
            errors.push(|| {
                formatted += 1;
                format!("row-{index}")
            });
        }

        assert_eq!(errors.reported(), &["row-0", "row-1"]);
        assert_eq!(errors.omitted(), 3);
        assert!(!errors.is_empty());
        assert_eq!(formatted, 2);

        let (reported, omitted) = errors.into_parts();
        assert_eq!(reported, vec!["row-0".to_string(), "row-1".to_string()]);
        assert_eq!(omitted, 3);
    }

    #[test]
    fn scan_directory_bounded_caps_walk_errors_at_production_while_collecting_valid_candidates() {
        let temp_root = canonical(&{
            let root = unique_temp_scan_root("bounded-walk-errors");
            fs::create_dir_all(root.join("root1")).expect("root1 created");
            fs::create_dir_all(root.join("root2")).expect("root2 created");
            fs::create_dir_all(root.join("outside")).expect("outside created");
            root
        });
        let root1 = temp_root.join("root1");
        let root2 = temp_root.join("root2");
        let outside = temp_root.join("outside");
        fs::write(root1.join("Kept.clap"), b"kept").expect("kept fixture written");
        for index in 0..10 {
            link_directory(&outside, &root1.join(format!("Link{index:02}")));
        }
        for index in 0..4 {
            link_directory(&outside, &root2.join(format!("Link{index:02}")));
        }

        let mut candidates = Vec::new();
        let mut errors = BoundedScanErrors::new(3);
        let mut notices = Vec::new();
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        assert!(scan_directory_bounded(
            &PinnedDirectory::open(&root1).expect("root1 opens"),
            &mut candidates,
            &mut errors,
            &mut notices,
            (usize::MAX, deadline),
        ));
        assert_eq!(errors.reported().len(), 3);
        assert_eq!(errors.omitted(), 7);
        assert!(
            candidates.iter().any(
                |candidate| candidate.path.file_name().and_then(|n| n.to_str())
                    == Some("Kept.clap")
            ),
            "{candidates:?}"
        );

        assert!(scan_directory_bounded(
            &PinnedDirectory::open(&root2).expect("root2 opens"),
            &mut candidates,
            &mut errors,
            &mut notices,
            (usize::MAX, deadline),
        ));
        let _ = fs::remove_dir_all(&temp_root);

        assert_eq!(errors.reported().len(), 3);
        assert_eq!(errors.omitted(), 11);
    }

    /// The window between authorizing a root and walking it: the root is
    /// swapped for a link to somewhere else once it is open. The walk lists
    /// the folder it opened, not the link's target.
    #[test]
    fn a_root_swapped_for_a_link_after_it_is_opened_is_walked_as_opened() {
        let temp_root = kept_and_planted_tree("scanner-root-swap");
        let root = temp_root.join("root");
        let pinned = PinnedDirectory::open(&root).expect("the root opens");

        fs::rename(&root, temp_root.join("moved")).expect("root moved aside");
        link_directory(&temp_root.join("outside"), &root);
        let (names, errors) = walk(&pinned);
        let _ = fs::remove_dir_all(&temp_root);

        assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
    }

    /// The same window one level down: a folder the walk has opened is
    /// swapped for a link before the walk lists it.
    #[test]
    fn a_folder_swapped_for_a_link_after_it_is_opened_is_walked_as_opened() {
        let temp_root = kept_and_planted_tree("scanner-folder-swap");
        let root = temp_root.join("root");
        let pinned_root = PinnedDirectory::open(&root).expect("the root opens");
        let vendor = pinned_root
            .entries()
            .expect("the root lists")
            .map(|entry| entry.expect("the entry reads"))
            .find(|entry| entry.name == "Vendor")
            .expect("Vendor is listed");
        let pinned_vendor = pinned_root.open_child(&vendor).expect("Vendor opens");

        fs::rename(root.join("Vendor"), root.join("Moved")).expect("Vendor moved aside");
        link_directory(&temp_root.join("outside"), &root.join("Vendor"));
        let (names, errors) = walk(&pinned_vendor);
        let _ = fs::remove_dir_all(&temp_root);

        assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
    }

    /// A link inside the root, in the platform's own form, is reported and
    /// never descended into.
    #[test]
    fn a_directory_link_inside_the_root_is_skipped() {
        let temp_root = kept_and_planted_tree("scanner-inner-link");
        let root = temp_root.join("root");
        link_directory(&temp_root.join("outside"), &root.join("Linked"));

        let (names, errors) = walk(&PinnedDirectory::open(&root).expect("the root opens"));
        let _ = fs::remove_dir_all(&temp_root);

        assert_eq!(names, vec!["Kept.clap".to_string()], "{errors:?}");
        assert!(
            errors.iter().any(
                |error| error.starts_with("Skipping symlinked plugin path: ")
                    && error.ends_with("Linked")
            ),
            "{errors:?}"
        );
    }

    /// A root reached through a link is refused when it is opened, whether
    /// the link is its last component or one above it.
    #[test]
    fn a_root_reached_through_a_link_does_not_open() {
        let temp_root = kept_and_planted_tree("scanner-linked-root");
        link_directory(&temp_root.join("root"), &temp_root.join("link"));

        let at_the_link = PinnedDirectory::open(&temp_root.join("link"));
        let below_the_link = PinnedDirectory::open(&temp_root.join("link").join("Vendor"));
        let _ = fs::remove_dir_all(&temp_root);

        assert!(
            matches!(at_the_link, Err(PinRefusal::Link)),
            "{at_the_link:?}"
        );
        assert!(
            matches!(below_the_link, Err(PinRefusal::Link | PinRefusal::Moved)),
            "{below_the_link:?}"
        );
    }

    /// The walk holds every folder it is inside open, and a relative open
    /// has no path-length ceiling, so nesting is bounded by depth instead.
    #[test]
    fn a_folder_nested_deeper_than_the_walk_descends_is_reported_and_not_entered() {
        let temp_root = unique_temp_scan_root("scanner-depth");
        let mut deepest = temp_root.join("root");
        for _ in 0..MAX_WALK_DEPTH {
            deepest = deepest.join("d");
        }
        fs::create_dir_all(deepest.join("d")).expect("nested tree created");
        fs::write(deepest.join("Shallow.clap"), b"at the limit").expect("plugin written");
        fs::write(deepest.join("d").join("Deep.clap"), b"past it").expect("plugin written");
        let temp_root = fs::canonicalize(&temp_root).expect("temp tree resolves");

        let (names, errors) =
            walk(&PinnedDirectory::open(&temp_root.join("root")).expect("the root opens"));
        let _ = fs::remove_dir_all(&temp_root);

        assert_eq!(names, vec!["Shallow.clap".to_string()], "{errors:?}");
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert!(
            errors[0].starts_with("Skipping plugin folder nested deeper than ")
                && errors[0].ends_with("d"),
            "{errors:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn scan_directory_accepts_a_canonicalized_windows_root() {
        let temp_root = unique_temp_scan_root("scanner-canonical-windows-root");
        fs::create_dir_all(temp_root.join("Vendor")).expect("scan directory should exist");
        let root =
            fs::canonicalize(&temp_root).expect("scan root should resolve to a verbatim path");
        let plugin = root.join("Vendor").join("Fixture.clap");
        fs::write(&plugin, b"enumeration fixture").expect("fixture should be written");

        let mut candidates = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(&root, &mut candidates, &mut errors, &mut notices);
        let _ = fs::remove_dir_all(&temp_root);

        assert!(
            errors.is_empty(),
            "canonicalized root should scan: {errors:?}"
        );
        assert!(notices.is_empty(), "CLAP should be supported: {notices:?}");
        assert_eq!(candidates.len(), 1, "{candidates:?}");
        assert_eq!(candidates[0].path, plugin);
        assert_eq!(candidates[0].format, PluginFormat::Clap);
        assert_eq!(candidates[0].entry_kind, EntryKind::Other);
    }

    #[cfg(unix)]
    #[test]
    fn scan_directory_skips_symlinked_plugin_paths() {
        let temp_root = unique_temp_scan_root("scanner-symlink-plugin");
        let scan_root = temp_root.join("scan-root");
        let outside_root = temp_root.join("outside");
        let outside_plugin = outside_root.join("escape.clap");
        let symlinked_plugin = scan_root.join("escape.clap");
        std::fs::create_dir_all(&scan_root).expect("scan root should be created");
        std::fs::create_dir_all(&outside_root).expect("outside root should be created");
        std::fs::write(&outside_plugin, b"not a real clap plugin")
            .expect("outside plugin placeholder should be written");
        std::os::unix::fs::symlink(&outside_plugin, &symlinked_plugin)
            .expect("symlink should be created");

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(
            &canonical(&scan_root),
            &mut plugins,
            &mut errors,
            &mut notices,
        );
        let _ = std::fs::remove_dir_all(&temp_root);

        assert!(
            plugins.is_empty(),
            "scanner must not register symlinked plugin paths: {plugins:?}"
        );
        assert!(
            errors
                .iter()
                .any(|error| error.contains("Skipping symlinked plugin path")),
            "expected symlink skip error, got {errors:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn scan_directory_skips_scan_roots_with_symlink_ancestors() {
        let temp_root = unique_temp_scan_root("scanner-symlink-root");
        let symlinked_scan_root = temp_root.join("scan-root");
        let outside_root = temp_root.join("outside");
        let outside_child = outside_root.join("Vendor");
        let outside_plugin = outside_child.join("escape.clap");
        std::fs::create_dir_all(&outside_child).expect("outside child should be created");
        std::fs::write(&outside_plugin, b"not a real clap plugin")
            .expect("outside plugin placeholder should be written");
        std::os::unix::fs::symlink(&outside_root, &symlinked_scan_root)
            .expect("scan root symlink should be created");

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(
            &symlinked_scan_root.join("Vendor"),
            &mut plugins,
            &mut errors,
            &mut notices,
        );
        let _ = std::fs::remove_dir_all(&temp_root);

        assert!(
            plugins.is_empty(),
            "scanner must not register plugins below symlinked scan roots: {plugins:?}"
        );
        assert!(
            errors
                .iter()
                .any(|error| error.contains("Skipping symlinked plugin path")),
            "expected symlink skip error, got {errors:?}"
        );
    }

    #[test]
    fn scan_directory_does_not_advertise_unsupported_native_bundles() {
        let temp_root = std::env::current_dir()
            .expect("current directory should resolve")
            .join("target")
            .join(
                unique_temp_scan_root("scanner-vst3-capabilities")
                    .file_name()
                    .expect("temp path should have a final component"),
            );
        let plugin_bundle = temp_root.join("Unmeasured.vst3");
        let audio_unit_bundle = temp_root.join("Unmeasured.component");
        let vst2_bundle = temp_root.join("Unmeasured.vst");
        std::fs::create_dir_all(&plugin_bundle).expect("VST3 placeholder should be created");
        std::fs::create_dir_all(&audio_unit_bundle)
            .expect("Audio Unit placeholder should be created");
        std::fs::create_dir_all(&vst2_bundle).expect("VST2 placeholder should be created");

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(
            &canonical(&temp_root),
            &mut plugins,
            &mut errors,
            &mut notices,
        );
        let _ = std::fs::remove_dir_all(&temp_root);

        assert_eq!(
            plugins
                .iter()
                .map(|candidate| candidate.format)
                .collect::<Vec<_>>(),
            vec![PluginFormat::Vst3],
            "only the hosted formats may be collected as candidates: {plugins:?}"
        );
        // Skipped in silence, an unloadable format is indistinguishable from an
        // empty folder. Each refusal names the format and why.
        assert!(notices.contains(&VST2_REFUSAL.to_string()), "{notices:?}");
        assert!(
            notices.contains(&AUDIO_UNIT_REFUSAL.to_string()),
            "{notices:?}"
        );
        // The whole point of the second channel: a folder of plugins Sourdaw
        // will not load is not a scan that went wrong.
        assert!(errors.is_empty(), "{errors:?}");
    }

    /// The walk applies the platform's single-file rule, and a bundle is one
    /// candidate however its module file is named: the Windows module inside
    /// `X.vst3/Contents/x86_64-win/` is itself a regular file named `X.vst3`,
    /// and collecting it beside its bundle would list one plugin twice.
    #[test]
    fn scan_directory_collects_a_single_file_vst3_only_where_the_platform_ships_one() {
        let temp_root = std::env::current_dir()
            .expect("current directory should resolve")
            .join("target")
            .join(
                unique_temp_scan_root("scanner-single-file-vst3")
                    .file_name()
                    .expect("temp path should have a final component"),
            );
        let single_file = temp_root.join("Legacy.vst3");
        let bundle = temp_root.join("Bundled.vst3");
        let bundled_module_folder = bundle.join("Contents").join("x86_64-win");
        std::fs::create_dir_all(&bundled_module_folder).expect("bundle should be created");
        std::fs::write(bundled_module_folder.join("Bundled.vst3"), b"")
            .expect("bundled module should be written");
        std::fs::write(&single_file, b"").expect("single-file module should be written");
        let root = canonical(&temp_root);

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(&root, &mut plugins, &mut errors, &mut notices);
        let _ = std::fs::remove_dir_all(&temp_root);

        let mut collected = plugins
            .iter()
            .map(|candidate| candidate.path.clone())
            .collect::<Vec<_>>();
        collected.sort();
        let expected = if cfg!(target_os = "windows") {
            vec![root.join("Bundled.vst3"), root.join("Legacy.vst3")]
        } else {
            vec![root.join("Bundled.vst3")]
        };
        assert_eq!(collected, expected);
        assert!(errors.is_empty(), "{errors:?}");
    }

    /// `Foo.VST3` is one bundle candidate and the walk never descends into it,
    /// so the inner module is not collected as a second, single-file plugin.
    ///
    /// Mutation this catches: matching the extension case-sensitively leaves
    /// neither bundle collected on macOS and Linux, and collects the inner
    /// module instead of the bundle on Windows.
    #[test]
    fn an_uppercase_bundle_extension_is_one_candidate_the_walk_does_not_enter() {
        let temp_root = std::env::current_dir()
            .expect("current directory should resolve")
            .join("target")
            .join(
                unique_temp_scan_root("scanner-uppercase-extension")
                    .file_name()
                    .expect("temp path should have a final component"),
            );
        let vst3 = temp_root.join("Upper.VST3");
        let module_folder = vst3.join("Contents").join("x86_64-win");
        std::fs::create_dir_all(&module_folder).expect("bundle should be created");
        std::fs::write(module_folder.join("Upper.vst3"), b"").expect("module should be written");
        let clap = temp_root.join("Upper.CLAP");
        std::fs::create_dir_all(&clap).expect("CLAP bundle should be created");
        let root = canonical(&temp_root);

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(&root, &mut plugins, &mut errors, &mut notices);
        let _ = std::fs::remove_dir_all(&temp_root);

        let mut collected = plugins
            .iter()
            .map(|candidate| (candidate.path.clone(), candidate.format))
            .collect::<Vec<_>>();
        collected.sort();
        assert_eq!(
            collected,
            vec![
                (root.join("Upper.CLAP"), PluginFormat::Clap),
                (root.join("Upper.VST3"), PluginFormat::Vst3)
            ]
        );
        assert!(errors.is_empty(), "{errors:?}");
    }

    /// With the Windows single-file rule on, an uppercase bundle directory is
    /// still the bundle, which is what stops the walk entering it.
    #[test]
    fn extensions_match_regardless_of_case_on_every_platform_rule() {
        for single_file_vst3_is_a_module in [false, true] {
            for (name, is_dir, expected) in [
                ("X.VST3", true, Some(PluginFormat::Vst3)),
                ("X.Vst3", true, Some(PluginFormat::Vst3)),
                ("X.CLAP", true, Some(PluginFormat::Clap)),
                ("X.CLAP", false, Some(PluginFormat::Clap)),
                ("X.ClAp", false, Some(PluginFormat::Clap)),
                ("X.COMPONENT", true, Some(PluginFormat::AudioUnit)),
                ("X.VST", true, Some(PluginFormat::Vst2)),
                (
                    "X.VST3",
                    false,
                    single_file_vst3_is_a_module.then_some(PluginFormat::Vst3),
                ),
                ("X.TXT", true, None),
            ] {
                assert_eq!(
                    detect_format_on(Path::new(name), is_dir, single_file_vst3_is_a_module),
                    expected,
                    "{name} (dir: {is_dir}, single-file rule: {single_file_vst3_is_a_module})"
                );
            }
        }
    }

    fn parameter_named(id: u32, name: &str) -> ScannedParameterDescriptor {
        ScannedParameterDescriptor {
            id,
            name: name.to_string(),
            module: None,
            min_value: 0.0,
            max_value: 1.0,
            default_value: 0.0,
            is_automatable: true,
            is_modulatable: false,
            is_stepped: false,
            is_enum: false,
        }
    }

    fn bundle_descriptor() -> ScannedDescriptor {
        ScannedDescriptor {
            format: "clap".to_string(),
            name: None,
            vendor: String::new(),
            descriptor_id: String::new(),
            version: String::new(),
            category: String::new(),
            parameters: None,
            parameter_metadata_reason: None,
            capabilities: None,
        }
    }

    #[test]
    fn a_bundle_is_valid_up_to_the_plugin_cap_and_refused_one_past_it() {
        let cap = MAX_SCANNED_BUNDLE_PLUGINS as usize;
        assert!(
            validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap]).is_ok()
        );
        assert!(
            validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap + 1])
                .is_err()
        );
    }

    /// A validator refusal is the reason the scan row carries to the renderer,
    /// so the variant and its text are pinned together.
    #[test]
    fn a_refused_helper_answer_names_its_cap_in_the_reason_the_renderer_receives() {
        let cap = MAX_SCANNED_BUNDLE_PLUGINS as usize;
        let refusal =
            validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap + 1])
                .expect_err("one past the cap");

        assert!(matches!(refusal, ScanError::TooManyBundlePlugins { count } if count == cap + 1));
        assert_eq!(
            refusal.to_string(),
            "The scan helper reported 33 plugins in one file, more than the 32 the scan accepts"
        );
        let foreign = validate_scanned_bundle(PluginFormat::Vst3, &[bundle_descriptor()])
            .expect_err("a clap row in a vst3 file");
        assert_eq!(
            foreign.to_string(),
            "The scan helper's descriptor answer named a format other than vst3"
        );
    }

    #[test]
    fn a_descriptor_naming_another_format_is_refused_in_both_directions() {
        let clap = bundle_descriptor();
        let mut vst3 = bundle_descriptor();
        vst3.format = PluginFormat::Vst3.wire_name().to_string();
        assert!(validate_scanned_bundle(PluginFormat::Clap, std::slice::from_ref(&clap)).is_ok());
        assert!(validate_scanned_bundle(PluginFormat::Vst3, std::slice::from_ref(&vst3)).is_ok());
        assert!(validate_scanned_bundle(PluginFormat::Vst3, std::slice::from_ref(&clap)).is_err());
        assert!(validate_scanned_bundle(PluginFormat::Clap, std::slice::from_ref(&vst3)).is_err());
        let mut vst3_sibling = clap.clone();
        vst3_sibling.format = PluginFormat::Vst3.wire_name().to_string();
        assert!(
            validate_scanned_bundle(PluginFormat::Clap, &[clap, vst3_sibling]).is_err(),
            "one mismatching sibling refuses the bundle"
        );
    }

    /// 256 parameters of 92-byte names cost 256 * (92 + 4 + 32) = 32 KiB
    /// exactly. Mutation this catches: dropping the `u32` term or the `+ 32`
    /// from `parameter_metadata_cost` leaves the one-byte-over case under the
    /// cap and accepted.
    #[test]
    fn parameter_metadata_is_accepted_at_the_byte_limit_and_refused_one_byte_over() {
        let at_limit = |last_name_len: usize| ScannedInstance {
            parameters: (0..256)
                .map(|id| {
                    parameter_named(id, &"m".repeat(if id == 255 { last_name_len } else { 92 }))
                })
                .collect(),
            ..ScannedInstance::default()
        };
        assert_eq!(MAX_SCANNED_PARAMETER_METADATA_BYTES, 256 * (92 + 4 + 32));
        assert!(validate_scanned_instance(PluginFormat::Clap, &at_limit(92)).is_ok());
        assert!(validate_scanned_instance(PluginFormat::Clap, &at_limit(93)).is_err());
    }

    #[test]
    fn a_module_of_exactly_the_name_cap_is_accepted() {
        let mut parameter = parameter_named(1, "p");
        parameter.module = Some("m".repeat(128));
        let instance = ScannedInstance {
            parameters: vec![parameter],
            ..ScannedInstance::default()
        };
        assert!(validate_scanned_instance(PluginFormat::Clap, &instance).is_ok());
    }

    #[test]
    fn a_descriptor_carrying_an_instance_pass_field_is_refused() {
        let mut with_parameters = bundle_descriptor();
        with_parameters.parameters = Some(Vec::new());
        let mut with_reason = bundle_descriptor();
        with_reason.parameter_metadata_reason = Some("reason".to_string());
        let mut with_capabilities = bundle_descriptor();
        with_capabilities.capabilities = Some(ScannedInstanceCapabilities::default());
        for (field, descriptor) in [
            ("parameters", with_parameters),
            ("parameter_metadata_reason", with_reason),
            ("capabilities", with_capabilities),
        ] {
            assert!(
                validate_scanned_bundle(PluginFormat::Clap, &[bundle_descriptor(), descriptor])
                    .is_err(),
                "{field}"
            );
        }
        assert!(validate_scanned_bundle(PluginFormat::Clap, &[bundle_descriptor()]).is_ok());
    }

    #[test]
    fn an_instance_is_held_to_each_clap_cap_on_both_sides_of_it() {
        let instance_with = |parameters: Vec<ScannedParameterDescriptor>| ScannedInstance {
            parameters,
            ..ScannedInstance::default()
        };
        let clap = PluginFormat::Clap;
        assert!(validate_scanned_instance(
            clap,
            &instance_with(vec![parameter_named(1, &"n".repeat(128))])
        )
        .is_ok());
        assert!(validate_scanned_instance(
            clap,
            &instance_with(vec![parameter_named(1, &"n".repeat(129))])
        )
        .is_err());
        let count =
            |count: u32| instance_with((0..count).map(|id| parameter_named(id, "p")).collect());
        assert!(validate_scanned_instance(clap, &count(256)).is_ok());
        assert!(validate_scanned_instance(clap, &count(257)).is_err());
        let mut with_module = parameter_named(1, "p");
        with_module.module = Some("m".repeat(129));
        assert!(validate_scanned_instance(clap, &instance_with(vec![with_module])).is_err());
        let heavy = instance_with(
            (0..256)
                .map(|id| parameter_named(id, &"m".repeat(128)))
                .collect(),
        );
        assert!(validate_scanned_instance(clap, &heavy).is_err());
        let channels = |outputs: u32| {
            let mut instance = ScannedInstance::default();
            instance.capabilities.audio_channels =
                Some(ScannedAudioChannelCounts { inputs: 0, outputs });
            instance
        };
        assert!(validate_scanned_instance(clap, &channels(1024)).is_ok());
        assert!(validate_scanned_instance(clap, &channels(1025)).is_err());
        let inputs = |inputs: u32| {
            let mut instance = ScannedInstance::default();
            instance.capabilities.audio_channels =
                Some(ScannedAudioChannelCounts { inputs, outputs: 0 });
            instance
        };
        assert!(validate_scanned_instance(clap, &inputs(1024)).is_ok());
        assert!(validate_scanned_instance(clap, &inputs(1025)).is_err());
        assert!(
            validate_scanned_instance(PluginFormat::Vst3, &channels(1025)).is_ok(),
            "the VST3 helper enforces no channel cap, so none is applied to its answer"
        );
    }

    /// One line per format, not one per plugin. A user with a folder of VST2
    /// bundles gets the reason once; this list is shown to them verbatim, and
    /// repeating it two hundred times buries everything else in it.
    #[test]
    fn a_folder_of_refused_bundles_reports_its_format_once() {
        let temp_root = std::env::current_dir()
            .expect("current directory should resolve")
            .join("target")
            .join(
                unique_temp_scan_root("scanner-refusal-dedupe")
                    .file_name()
                    .expect("temp path should have a final component"),
            );
        for index in 0..5 {
            std::fs::create_dir_all(temp_root.join(format!("Vendor{index}.vst")))
                .expect("VST2 placeholder should be created");
        }

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(
            &canonical(&temp_root),
            &mut plugins,
            &mut errors,
            &mut notices,
        );
        let _ = std::fs::remove_dir_all(&temp_root);

        assert!(plugins.is_empty());
        assert_eq!(notices, vec![VST2_REFUSAL.to_string()]);
        assert!(errors.is_empty(), "{errors:?}");
    }

    /// Sourdaw scans the roots of every format it recognises, so this is the
    /// *ordinary* outcome for a user who owns any plugin in a refused format at
    /// all. On the error channel it would render the scan destructively and
    /// withhold the success badge forever, on every scan, for a run in which
    /// nothing went wrong.
    #[test]
    fn a_scan_that_only_refused_formats_reports_no_error() {
        let temp_root = std::env::current_dir()
            .expect("current directory should resolve")
            .join("target")
            .join(
                unique_temp_scan_root("scanner-refusal-not-an-error")
                    .file_name()
                    .expect("temp path should have a final component"),
            );
        std::fs::create_dir_all(temp_root.join("Vendor.vst"))
            .expect("VST2 placeholder should be created");
        std::fs::create_dir_all(temp_root.join("Vendor.component"))
            .expect("Audio Unit placeholder should be created");

        let mut plugins = Vec::new();
        let mut errors = Vec::new();
        let mut notices = Vec::new();
        scan_directory(
            &canonical(&temp_root),
            &mut plugins,
            &mut errors,
            &mut notices,
        );
        let _ = std::fs::remove_dir_all(&temp_root);

        assert!(plugins.is_empty());
        assert!(
            errors.is_empty(),
            "a refusal is not a failure and may not ride the error channel: {errors:?}"
        );
        assert_eq!(notices.len(), 2, "{notices:?}");
    }

    /// Each refusal has to say which format it is about and why that format is
    /// refused. "Unsupported" sends a user looking for a setting to turn on.
    #[test]
    fn every_refusal_names_its_format_and_its_reason() {
        let vst2 = unsupported_format_refusal("vst2").expect("VST2 must be refused, not loaded");
        assert!(vst2.contains("VST2"), "{vst2}");
        assert!(vst2.contains("October 2018"), "{vst2}");

        let audio_unit = unsupported_format_refusal("au").expect("AU must be refused, not loaded");
        assert!(audio_unit.contains("Audio Unit"), "{audio_unit}");
        assert!(audio_unit.contains("macOS-only"), "{audio_unit}");

        for hosted in ["clap", "vst3"] {
            assert_eq!(
                unsupported_format_refusal(hosted),
                None,
                "{hosted} is hosted, so it must not carry a refusal"
            );
        }
    }

    /// `ALL` is what every registry-wide check iterates, so a format missing
    /// from it is a format those checks never look at. The match is exhaustive
    /// and has no wildcard: a new variant stops this compiling until it is
    /// listed.
    #[test]
    fn every_recognised_format_is_listed() {
        for format in PluginFormat::ALL {
            match format {
                PluginFormat::Clap
                | PluginFormat::Vst3
                | PluginFormat::Vst2
                | PluginFormat::AudioUnit => {}
            }
        }

        let mut wire_names: Vec<&str> = PluginFormat::ALL
            .iter()
            .map(|format| format.wire_name())
            .collect();
        wire_names.sort_unstable();
        wire_names.dedup();
        assert_eq!(
            wire_names.len(),
            PluginFormat::ALL.len(),
            "two formats sharing a wire name would make the registry ambiguous"
        );
    }

    /// The wire name is the only form that crosses the worker protocol and the
    /// registry file, so a format that cannot be read back from its own name is
    /// a row nothing can resolve.
    #[test]
    fn every_format_round_trips_through_its_wire_name() {
        for format in PluginFormat::ALL {
            assert_eq!(
                PluginFormat::from_wire_name(format.wire_name()),
                Some(format),
                "{} must read back as itself",
                format.wire_name()
            );
        }

        assert_eq!(PluginFormat::from_wire_name("mystery"), None);
        assert_eq!(PluginFormat::from_wire_name(""), None);
    }

    /// Which formats have a scan extractor, stated as a property of the registry
    /// rather than of any one call site. Every other recognised format carries a
    /// refusal, so the walk can never pass a file over in silence.
    #[test]
    fn only_the_hosted_formats_have_a_scan_extractor() {
        for format in PluginFormat::ALL {
            match format.scan_support() {
                FormatScanSupport::Extractor => assert!(
                    matches!(format, PluginFormat::Clap | PluginFormat::Vst3),
                    "{} gained an extractor without the packet that implements one",
                    format.wire_name()
                ),
                FormatScanSupport::NoExtractor(refusal) => assert!(
                    !refusal.is_empty(),
                    "{} has no extractor and owes the user a reason",
                    format.wire_name()
                ),
            }
        }
    }

    /// A `.vst` bundle sitting in an authorized root is plausibly a misplaced
    /// VST2 plugin, and naming it beats passing it over.
    #[test]
    fn a_vst2_bundle_in_an_authorized_root_is_recognised_so_it_can_be_refused() {
        assert_eq!(
            detect_format(Path::new("/plugins/Vendor.vst"), true),
            Some(PluginFormat::Vst2)
        );
    }

    /// A bare `.dll` is not claimed as a VST2 plugin, and the reason is where
    /// the walk actually meets one: in vendor subfolders of the Windows VST3
    /// and CLAP roots, which are full of support and runtime DLLs, and in
    /// whatever folder the user granted. Nothing short of loading a DLL tells a
    /// VST2 plugin from those, so claiming they are VST2 plugins Sourdaw will
    /// never load is a fabricated statement about a file that is not a plugin.
    #[test]
    fn a_bare_dll_is_not_claimed_to_be_a_vst2_plugin() {
        assert_eq!(detect_format(Path::new("/plugins/Vendor.dll"), false), None);
        assert_eq!(
            detect_format(Path::new("/plugins/Vendor Support.dll"), false),
            None
        );
    }

    /// A Windows plug-in installed in the pre-3.6.10 single-file shape is a
    /// DLL named `X.vst3`, and the walk has to find it.
    #[test]
    fn a_single_file_vst3_is_a_vst3_module_where_the_platform_ships_one() {
        assert_eq!(
            detect_format_on(Path::new("/plugins/Vendor.vst3"), false, true),
            Some(PluginFormat::Vst3)
        );
    }

    /// Where `.vst3` has only ever been a bundle, a regular file of that name
    /// is not a plugin, and the bundle is recognised either way.
    #[test]
    fn a_single_file_vst3_is_refused_where_the_format_is_only_a_bundle() {
        assert_eq!(
            detect_format_on(Path::new("/plugins/Vendor.vst3"), false, false),
            None
        );
        for single_file_vst3_is_a_module in [false, true] {
            assert_eq!(
                detect_format_on(
                    Path::new("/plugins/Vendor.vst3"),
                    true,
                    single_file_vst3_is_a_module
                ),
                Some(PluginFormat::Vst3)
            );
        }
    }

    /// The platform binding: Windows takes the single-file shape and macOS and
    /// Linux keep refusing it.
    #[test]
    fn this_platform_applies_its_own_single_file_vst3_rule() {
        let expected = if cfg!(target_os = "windows") {
            Some(PluginFormat::Vst3)
        } else {
            None
        };
        assert_eq!(
            detect_format(Path::new("/plugins/Vendor.vst3"), false),
            expected
        );
    }

    #[test]
    fn a_clap_bundle_directory_is_recognised_as_clap() {
        assert_eq!(
            detect_format(Path::new("/plugins/Vendor.clap"), true),
            Some(PluginFormat::Clap)
        );
    }

    #[test]
    fn clap_bundle_executable_path_resolves_contents_macos() {
        assert_eq!(
            clap_bundle_executable_path(Path::new("/Library/Audio/Plug-Ins/CLAP/Surge XT.clap"))
                .expect("a named bundle should resolve"),
            PathBuf::from("/Library/Audio/Plug-Ins/CLAP/Surge XT.clap/Contents/MacOS/Surge XT")
        );
    }

    #[test]
    fn clap_bundle_executable_path_fails_for_root() {
        assert!(clap_bundle_executable_path(Path::new("/")).is_err());
    }

    // ── Category derived from CLAP features ─────────────────────────────
    //
    // Every scanned plugin used to be reported as an "effect". The plugin
    // browser routes on that string — an instrument added as an effect lands in
    // the wrong place — and the descriptor that answers the question was already
    // being read and thrown away.

    fn features(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn an_instrument_is_categorised_as_an_instrument_not_an_effect() {
        assert_eq!(
            category_from_clap_features(&features(&["instrument", "synthesizer", "stereo"])),
            "instrument"
        );
    }

    #[test]
    fn a_synthesizer_or_sampler_without_the_instrument_feature_still_reads_as_one() {
        // The spec lists `instrument` as the primary category, but plugins in
        // the wild ship the sub-feature alone. Routing on it is still correct.
        assert_eq!(
            category_from_clap_features(&features(&["synthesizer"])),
            "instrument"
        );
        assert_eq!(
            category_from_clap_features(&features(&["sampler", "stereo"])),
            "instrument"
        );
        assert_eq!(
            category_from_clap_features(&features(&["drum-machine"])),
            "instrument"
        );
    }

    #[test]
    fn a_note_effect_is_not_an_audio_effect() {
        // An arpeggiator takes notes and emits notes; sending it down an audio
        // chain is the wrong routing decision.
        assert_eq!(
            category_from_clap_features(&features(&["note-effect"])),
            "note-effect"
        );
    }

    #[test]
    fn an_analyzer_is_reported_as_an_analyzer() {
        assert_eq!(
            category_from_clap_features(&features(&["analyzer", "stereo"])),
            "analyzer"
        );
    }

    #[test]
    fn an_audio_effect_and_an_unlabelled_plugin_both_read_as_effect() {
        assert_eq!(
            category_from_clap_features(&features(&["audio-effect", "reverb"])),
            "effect"
        );
        // No features at all: "effect" is the safe default, and it is the same
        // answer the old hardcode gave, so nothing regresses.
        assert_eq!(category_from_clap_features(&[]), "effect");
    }

    #[test]
    fn instrument_wins_over_a_co_listed_effect_feature() {
        // Plugins that both synthesise and process list several categories.
        // Instrument is the routing-relevant one.
        assert_eq!(
            category_from_clap_features(&features(&["audio-effect", "instrument"])),
            "instrument"
        );
    }

    #[test]
    fn scan_candidate_bind_succeeds_unchanged_and_refuses_swapped_parent_or_replaced_entry() {
        let temp_root = canonical(&{
            let root = unique_temp_scan_root("candidate-bind");
            fs::create_dir_all(root.join("root").join("Vendor")).expect("vendor created");
            fs::create_dir_all(root.join("outside")).expect("outside created");
            root
        });
        let root = temp_root.join("root");
        let vendor = root.join("Vendor");
        let outside = temp_root.join("outside");
        let kept = vendor.join("Kept.clap");
        let replaced = vendor.join("Replaced.clap");
        fs::write(&kept, b"kept").expect("kept written");
        fs::write(&replaced, b"replaced").expect("replaced written");
        fs::write(outside.join("New.clap"), b"new").expect("new written");
        fs::hard_link(&kept, outside.join("Kept.clap")).expect("hard link created");

        let mut candidates = Vec::new();
        let mut errors = BoundedScanErrors::new(usize::MAX);
        let mut notices = Vec::new();
        let pinned_root = PinnedDirectory::open(&root).expect("root opens");
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        assert!(scan_directory_bounded(
            &pinned_root,
            &mut candidates,
            &mut errors,
            &mut notices,
            (usize::MAX, deadline),
        ));
        drop(pinned_root);
        assert!(errors.is_empty(), "{errors:?}");
        candidates.sort();
        assert_eq!(candidates.len(), 2, "{candidates:?}");

        let kept_candidate = candidates[0].clone();
        let replaced_candidate = candidates[1].clone();
        assert!(kept_candidate.bind().is_ok());

        fs::rename(outside.join("New.clap"), &replaced).expect("replaced overwritten");
        assert!(matches!(replaced_candidate.bind(), Err(PinRefusal::Moved)));

        #[cfg(unix)]
        {
            fs::remove_file(&replaced).expect("replaced removed");
            std::os::unix::fs::symlink(outside.join("Kept.clap"), &replaced)
                .expect("replaced symlinked");
            assert!(matches!(replaced_candidate.bind(), Err(PinRefusal::Link)));
        }

        fs::rename(&vendor, temp_root.join("moved")).expect("vendor moved");
        fs::rename(&outside, &vendor).expect("outside moved into place");
        let parent_swap = kept_candidate.bind();
        let _ = fs::remove_dir_all(&temp_root);

        assert!(
            matches!(parent_swap, Err(PinRefusal::Moved)),
            "{parent_swap:?}"
        );
    }
}

// ── CLAP metadata extraction ────────────────────────────────────────────

/// `Contents/MacOS/<name>` — the CLAP bundle's executable.
pub fn clap_bundle_executable_path(bundle: &Path) -> Result<PathBuf, ScanError> {
    let stem = bundle
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| ScanError::ClapBundleNoUsableName {
            bundle: bundle.to_path_buf(),
        })?;
    Ok(bundle.join("Contents").join("MacOS").join(stem))
}

/// Resolve the dynamic library path for a CLAP candidate.
///
/// On macOS, if `path` is a directory bundle, returns its `Contents/MacOS/<name>`
/// executable binary. If `path` is a flat file (or on other platforms), returns `path`.
pub fn clap_library_path(path: &Path) -> Result<PathBuf, ScanError> {
    if path.is_dir() {
        #[cfg(target_os = "macos")]
        {
            let exe = clap_bundle_executable_path(path)?;
            if exe.exists() {
                return Ok(exe);
            }
            let macos_dir = path.join("Contents").join("MacOS");
            if let Ok(entries) = std::fs::read_dir(&macos_dir) {
                for entry in entries.flatten() {
                    let entry_path = entry.path();
                    if entry_path.is_file() {
                        return Ok(entry_path);
                    }
                }
            }
            Ok(exe)
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(ScanError::ClapDirectoryBundleUnsupported {
                path: path.to_path_buf(),
            })
        }
    } else {
        Ok(path.to_path_buf())
    }
}

/// Load a CLAP plugin temporarily to read the descriptors of every plugin its
/// factory declares.
///
/// Returns everything the descriptors carry in one pass, one row per plugin in
/// factory order. It used to return only vendor and id, and the caller that
/// wanted the id `dlopen`ed the plugin a second time to get it — so every CLAP
/// was loaded, init'd and deinit'd twice per scan. Then it returned only the
/// first plugin's row, and the rest of a multi-plugin bundle never reached the
/// browse list at all.
///
/// Loads the library at `path` and runs the plugin's entry points, so it must
/// only run in the bounded scan worker, never in the app process.
pub fn extract_clap_metadata(path: &Path) -> Result<Vec<ClapDescriptorMetadata>, ScanError> {
    let module = ClapModule::open(path)?;
    // SAFETY: `module` is an opened, initialized `ClapModule` that stays alive
    // past the end of this function, so `module.entry()` points to a live entry
    // inside its mapped DSO.
    let entry_ref = unsafe { &*module.entry() };
    // SAFETY: `entry_ref` belongs to `module`, whose `init` succeeded and whose
    // `deinit` runs only after the last `Arc<ClapModule>` drops (after this call).
    unsafe { extract_from_factory(entry_ref) }
}

/// Create one CLAP instance — the plugin `plugin_id` names inside the bundle —
/// in the scan worker, inspect the extensions discovery needs — `clap.params`,
/// `clap.audio-ports`, `clap.gui` — and destroy it without activation. The app
/// process never receives the instance.
///
/// Loads the library at `path` and runs third-party CLAP entry points, so it
/// must only run in the bounded scan worker.
pub fn extract_clap_instance_metadata(
    path: &Path,
    plugin_id: &str,
) -> Result<ScannedInstance, ScanError> {
    let module = ClapModule::open(path)?;
    // SAFETY: `module` is an opened, initialized `ClapModule` that stays alive
    // past the end of this function, so `module.entry()` points to a live entry
    // inside its mapped DSO.
    let entry_ref = unsafe { &*module.entry() };
    // SAFETY: `entry_ref` belongs to `module`, whose `init` succeeded and whose
    // `deinit` runs only after the last `Arc<ClapModule>` drops (after this call).
    unsafe { extract_instance_metadata_from_factory(entry_ref, plugin_id) }
}

/// Read a C string that may be null, as an owned `String`.
///
/// # Safety
/// `value` must be null or point to a NUL-terminated string that stays valid for the call.
unsafe fn owned_c_string(value: *const i8) -> String {
    if value.is_null() {
        return String::new();
    }
    // SAFETY: `value` is non-null (checked above) and NUL-terminated per this fn's contract.
    unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned()
}

/// The bundle's plugin factory, or why it cannot be reached.
///
/// # Safety
/// `entry_ref` must belong to a loaded CLAP library that stays loaded, with its entry `init`
/// called and `deinit` not yet called, for as long as the returned reference is used.
unsafe fn plugin_factory(entry_ref: &clap_plugin_entry) -> Result<&clap_plugin_factory, ScanError> {
    let factory_id = CLAP_PLUGIN_FACTORY_ID.as_ptr();
    let factory_ptr = match entry_ref.get_factory {
        // SAFETY: `get_factory` is the init'd entry's own callback and `factory_id` is a
        // NUL-terminated static CLAP factory id.
        Some(get_factory) => unsafe { get_factory(factory_id) },
        None => return Err(ScanError::EntryNoFactoryLookup),
    };
    if factory_ptr.is_null() {
        return Err(ScanError::EntryNoFactory);
    }
    // SAFETY: a non-null pointer for the plugin-factory id is a `clap_plugin_factory` owned by the
    // library, which stays loaded for the returned borrow per this fn's contract.
    Ok(unsafe { &*(factory_ptr as *const clap_plugin_factory) })
}

/// Every descriptor the factory declares, in factory order.
///
/// CLAP's factory is count/index shaped: `get_plugin_count` reports how many
/// plugins the bundle declares and `get_plugin_descriptor(index)` returns each
/// one, so walking index 0 alone registers only the first plugin of a
/// multi-plugin bundle and hides the rest — u-he and other vendors ship
/// several plugins behind one `.clap` file.
///
/// # Safety
/// `factory` must be a live CLAP plugin factory of an init'd entry whose library stays loaded
/// for as long as the returned descriptor references are used.
unsafe fn factory_plugin_descriptors(
    factory: &clap_plugin_factory,
) -> Result<Vec<&clap_sys::plugin::clap_plugin_descriptor>, ScanError> {
    let count = match factory.get_plugin_count {
        // SAFETY: `get_plugin_count` is the live factory's own callback and receives that factory.
        Some(get_plugin_count) => unsafe { get_plugin_count(factory) },
        None => return Err(ScanError::FactoryNoPluginCount),
    };
    if count == 0 {
        return Err(ScanError::FactoryEmpty);
    }
    if count > MAX_SCANNED_BUNDLE_PLUGINS {
        return Err(ScanError::FactoryPluginCountExceedsBounds);
    }
    let get_descriptor = match factory.get_plugin_descriptor {
        Some(get_descriptor) => get_descriptor,
        None => return Err(ScanError::FactoryNoDescriptorLookup),
    };
    let mut descriptors = Vec::with_capacity(count as usize);
    for index in 0..count {
        // SAFETY: `index` is below the count the factory reported, as `get_plugin_descriptor`
        // requires, and the factory is live per this fn's contract.
        let descriptor = unsafe { get_descriptor(factory, index) };
        if descriptor.is_null() {
            return Err(ScanError::FactoryNullDescriptor);
        }
        // SAFETY: `descriptor` is non-null (checked above); CLAP keeps a descriptor valid while
        // the library stays loaded, which this fn's contract guarantees.
        descriptors.push(unsafe { &*descriptor });
    }
    Ok(descriptors)
}

unsafe fn bounded_parameter_name(value: &[std::os::raw::c_char]) -> Result<String, ScanError> {
    let Some(length) = value.iter().position(|character| *character == 0) else {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Name,
            defect: ParameterTextDefect::NotNullTerminated,
        });
    };
    if length == 0 || length > MAX_SCANNED_PARAMETER_NAME_BYTES {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Name,
            defect: ParameterTextDefect::ExceedsBounds,
        });
    }
    let bytes = value[..length]
        .iter()
        .map(|character| *character as u8)
        .collect::<Vec<_>>();
    let name = std::str::from_utf8(&bytes).map_err(|_| ScanError::ParameterText {
        field: ParameterTextField::Name,
        defect: ParameterTextDefect::NotUtf8,
    })?;
    if name.chars().any(char::is_control) {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Name,
            defect: ParameterTextDefect::ControlCharacters,
        });
    }
    Ok(name.to_string())
}

unsafe fn bounded_parameter_module(
    value: &[std::os::raw::c_char],
) -> Result<Option<String>, ScanError> {
    let Some(length) = value.iter().position(|character| *character == 0) else {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Module,
            defect: ParameterTextDefect::NotNullTerminated,
        });
    };
    if length == 0 {
        return Ok(None);
    }
    if length > MAX_SCANNED_PARAMETER_NAME_BYTES {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Module,
            defect: ParameterTextDefect::ExceedsBounds,
        });
    }
    let bytes = value[..length]
        .iter()
        .map(|character| *character as u8)
        .collect::<Vec<_>>();
    let module = std::str::from_utf8(&bytes).map_err(|_| ScanError::ParameterText {
        field: ParameterTextField::Module,
        defect: ParameterTextDefect::NotUtf8,
    })?;
    if module.chars().any(char::is_control) {
        return Err(ScanError::ParameterText {
            field: ParameterTextField::Module,
            defect: ParameterTextDefect::ControlCharacters,
        });
    }
    Ok(Some(module.to_string()))
}

/// # Safety
/// `plugin` must be an init'd, not yet destroyed CLAP plugin instance and `parameters` the
/// `clap.params` extension that same instance returned, called on the thread that owns it.
unsafe fn extract_parameters_from_extension(
    plugin: *const clap_sys::plugin::clap_plugin,
    parameters: &clap_plugin_params,
) -> Result<Vec<ScannedParameterDescriptor>, ScanError> {
    let count = match parameters.count {
        // SAFETY: `count` is the extension's own callback and `plugin` is the instance it came
        // from, per this fn's contract.
        Some(count) => unsafe { count(plugin) },
        None => return Err(ScanError::ParametersNoCount),
    };
    if count > MAX_SCANNED_PARAMETER_DESCRIPTORS {
        return Err(ScanError::ParameterCountExceedsBounds);
    }
    let get_info = match parameters.get_info {
        Some(get_info) => get_info,
        None => return Err(ScanError::ParametersNoInfo),
    };
    let mut ids = BTreeSet::new();
    let mut metadata_bytes = 0usize;
    let mut descriptors = Vec::with_capacity(count as usize);
    for index in 0..count {
        // SAFETY: `clap_param_info` is a plain C struct of integers, floats, byte arrays and a
        // nullable cookie pointer, for which all-zero bytes is a valid value.
        let mut info: clap_param_info = unsafe { mem::zeroed() };
        // SAFETY: `get_info` is the extension's own callback, `index` is below the bounded count
        // it reported, and `info` is a live out-parameter.
        let described = unsafe { get_info(plugin, index, &mut info) };
        if !described {
            return Err(ScanError::ParametersIncomplete);
        }
        if info.id == CLAP_INVALID_ID || !ids.insert(info.id) {
            return Err(ScanError::ParameterIdsInvalid);
        }
        if !info.min_value.is_finite()
            || !info.max_value.is_finite()
            || !info.default_value.is_finite()
            || info.min_value > info.default_value
            || info.default_value > info.max_value
        {
            return Err(ScanError::ParameterBoundsInvalid);
        }
        // SAFETY: the callee performs no unsafe operation; it only scans the `info.name` array
        // owned by this frame for a NUL within bounds.
        let name = unsafe { bounded_parameter_name(&info.name) }?;
        // SAFETY: as above, the callee only scans the `info.module` array owned by this frame.
        let module = unsafe { bounded_parameter_module(&info.module) }?;
        metadata_bytes =
            metadata_bytes.saturating_add(parameter_metadata_cost(&name, module.as_deref()));
        if metadata_bytes > MAX_SCANNED_PARAMETER_METADATA_BYTES {
            return Err(ScanError::ParameterMetadataExceedsBounds);
        }
        descriptors.push(ScannedParameterDescriptor {
            id: info.id,
            name,
            module,
            min_value: info.min_value,
            max_value: info.max_value,
            default_value: info.default_value,
            is_automatable: info.flags & CLAP_PARAM_IS_AUTOMATABLE != 0
                && info.flags & CLAP_PARAM_IS_READONLY == 0,
            is_modulatable: info.flags & CLAP_PARAM_IS_MODULATABLE != 0
                && info.flags & CLAP_PARAM_IS_READONLY == 0,
            is_stepped: info.flags & CLAP_PARAM_IS_STEPPED != 0,
            is_enum: info.flags & CLAP_PARAM_IS_ENUM != 0,
        });
    }
    descriptors.sort_by_key(|descriptor| descriptor.id);
    Ok(descriptors)
}

/// Sum the channels a plugin declares on one direction's audio ports.
///
/// Both loop bounds come from the plugin, so both are checked before they are
/// trusted. A port the plugin refuses to describe is a failure rather than a
/// skipped row: a partial sum reported as a channel count is the same class of
/// fabrication as the hardcoded zero this replaces.
///
/// # Safety
/// `plugin` must be an init'd, not yet destroyed CLAP plugin instance and `audio_ports` the
/// `clap.audio-ports` extension that same instance returned, called on the thread that owns it.
unsafe fn audio_channel_count(
    plugin: *const clap_sys::plugin::clap_plugin,
    audio_ports: &clap_plugin_audio_ports,
    is_input: bool,
) -> Result<u32, ScanError> {
    let count = match audio_ports.count {
        // SAFETY: `count` is the extension's own callback and `plugin` is the instance it came
        // from, per this fn's contract.
        Some(count) => unsafe { count(plugin, is_input) },
        None => return Err(ScanError::AudioPortsNoCount),
    };
    if count > MAX_SCANNED_AUDIO_PORTS {
        return Err(ScanError::AudioPortCountExceedsBounds);
    }
    let get = match audio_ports.get {
        Some(get) => get,
        None => return Err(ScanError::AudioPortsNoInfo),
    };

    let mut channels: u32 = 0;
    for index in 0..count {
        // SAFETY: `clap_audio_port_info` is a plain C struct of integers, a byte array and a
        // nullable pointer, for which all-zero bytes is a valid value.
        let mut info: clap_audio_port_info = unsafe { mem::zeroed() };
        // SAFETY: `get` is the extension's own callback, `index` is below the bounded count it
        // reported, and `info` is a live out-parameter.
        let described = unsafe { get(plugin, index, is_input, &mut info) };
        if !described {
            return Err(ScanError::AudioPortsIncomplete);
        }
        channels = channels.saturating_add(info.channel_count);
        if channels > MAX_SCANNED_AUDIO_CHANNELS {
            return Err(ScanError::AudioChannelCountExceedsBounds);
        }
    }
    Ok(channels)
}

/// Read the plugin's declared audio channel counts, or `None` when it does not
/// implement `clap.audio-ports` at all.
///
/// Queried after `init` and before any `activate`, which is where CLAP defines
/// the port list to be stable and readable on the main thread.
///
/// # Safety
/// `plugin` must be an init'd, not yet destroyed CLAP plugin instance and `get_extension` its own
/// `get_extension` callback, called on the thread that owns the instance.
unsafe fn extract_audio_channels(
    plugin: *const clap_sys::plugin::clap_plugin,
    get_extension: unsafe extern "C" fn(
        *const clap_sys::plugin::clap_plugin,
        *const std::os::raw::c_char,
    ) -> *const std::ffi::c_void,
) -> Result<Option<ScannedAudioChannelCounts>, ScanError> {
    // SAFETY: `get_extension` belongs to `plugin` per this fn's contract and the id is a
    // NUL-terminated static CLAP extension id.
    let extension = unsafe { get_extension(plugin, CLAP_EXT_AUDIO_PORTS.as_ptr()) };
    if extension.is_null() {
        return Ok(None);
    }
    // SAFETY: a non-null answer for `CLAP_EXT_AUDIO_PORTS` is a `clap_plugin_audio_ports` owned by
    // the plugin instance, which outlives this call.
    let audio_ports = unsafe { &*(extension as *const clap_plugin_audio_ports) };
    // SAFETY: `plugin` and `audio_ports` are the instance and extension this fn's contract names.
    let inputs = unsafe { audio_channel_count(plugin, audio_ports, true) }?;
    // SAFETY: as above.
    let outputs = unsafe { audio_channel_count(plugin, audio_ports, false) }?;
    Ok(Some(ScannedAudioChannelCounts { inputs, outputs }))
}

/// Inspect the one plugin `plugin_id` names in the bundle. The id is the
/// caller's — the descriptor pass already read it — because the plugin to
/// instantiate is a choice about the bundle, not a fact the factory hands out
/// on its own.
///
/// # Safety
/// `entry_ref` must belong to a loaded CLAP library that stays loaded, with its entry `init`
/// called and `deinit` not yet called, for the whole call, on the thread that init'd it.
unsafe fn extract_instance_metadata_from_factory(
    entry_ref: &clap_plugin_entry,
    plugin_id: &str,
) -> Result<ScannedInstance, ScanError> {
    // SAFETY: `entry_ref` is init'd and its library loaded for this whole call, per this fn's contract.
    let factory = unsafe { plugin_factory(entry_ref) }?;
    if plugin_id.is_empty() {
        return Err(ScanError::InstanceNoPluginId);
    }
    let plugin_id = CString::new(plugin_id).map_err(|_| ScanError::DescriptorIdHasNul)?;
    let host = create_host_descriptor();
    let create_plugin = match factory.create_plugin {
        Some(create_plugin) => create_plugin,
        None => return Err(ScanError::FactoryNoCreate),
    };
    // SAFETY: `create_plugin` is the live factory's own callback; `host` is a live host
    // descriptor and `plugin_id` a NUL-terminated string, both outliving the call.
    let plugin = unsafe { create_plugin(factory, &host, plugin_id.as_ptr()) };
    if plugin.is_null() {
        return Err(ScanError::InstanceNotCreated);
    }
    // SAFETY: `plugin` is non-null (checked above) and stays valid until `destroy` below.
    let plugin_ref = unsafe { &*plugin };
    let destroy = plugin_ref.destroy;
    let result = (|| {
        let init = plugin_ref.init.ok_or(ScanError::InstanceNoInit)?;
        // SAFETY: `init` is the instance's own callback, called once on a created, not yet destroyed instance.
        let initialized = unsafe { init(plugin) };
        if !initialized {
            return Err(ScanError::InstanceInitFailed);
        }
        // No extension lookup at all: the plugin can declare no parameters, no
        // audio ports and no editor, and every one of those is a fact rather
        // than a gap — `clap.audio-ports` is reported as present-and-empty
        // because the instance answered, which is what separates it from an
        // inspection that never ran.
        let Some(get_extension) = plugin_ref.get_extension else {
            return Ok(ScannedInstance {
                parameters: Vec::new(),
                capabilities: ScannedInstanceCapabilities {
                    audio_channels: None,
                    has_custom_ui: Some(false),
                },
            });
        };

        // SAFETY: `get_extension` is the init'd instance's own callback and the id is a
        // NUL-terminated static CLAP extension id.
        let parameters_extension = unsafe { get_extension(plugin, CLAP_EXT_PARAMS.as_ptr()) };
        let parameters = if parameters_extension.is_null() {
            Vec::new()
        } else {
            // SAFETY: a non-null answer for `CLAP_EXT_PARAMS` is a `clap_plugin_params` owned by
            // the instance, which stays alive until `destroy` below.
            let parameters_ref = unsafe { &*(parameters_extension as *const clap_plugin_params) };
            // SAFETY: `plugin` is init'd and not yet destroyed, and `parameters_ref` is its own
            // `clap.params` extension.
            unsafe { extract_parameters_from_extension(plugin, parameters_ref) }?
        };

        // SAFETY: `plugin` is init'd and not yet destroyed, and `get_extension` is its own callback.
        let audio_channels = unsafe { extract_audio_channels(plugin, get_extension) }?;
        // Presence is the whole query. Nothing is called through the
        // extension: the scan worker never creates a window, and
        // `clap.gui` being there is exactly what the runtime host
        // (`ClapWrapper::has_gui`) treats as "this plugin has an editor".
        // SAFETY: `get_extension` is the init'd instance's own callback and the id is a
        // NUL-terminated static CLAP extension id; only the returned pointer's nullness is read.
        let gui_extension = unsafe { get_extension(plugin, CLAP_EXT_GUI.as_ptr()) };

        Ok(ScannedInstance {
            parameters,
            capabilities: ScannedInstanceCapabilities {
                audio_channels,
                has_custom_ui: Some(!gui_extension.is_null()),
            },
        })
    })();
    if let Some(destroy) = destroy {
        // SAFETY: `destroy` is the instance's own callback; the instance is destroyed exactly
        // once, after the last use of `plugin` above.
        unsafe { destroy(plugin) };
    } else {
        return Err(ScanError::InstanceNoDestroy);
    }
    result
}

/// Read the CLAP feature list, a null-terminated array of C strings.
///
/// A null array pointer means the plugin declared no features, which is legal
/// and reads as an empty list rather than as an error.
///
/// # Safety
/// `features` must be null or point to an array of pointers terminated by a null pointer, each
/// other element pointing to a NUL-terminated string, all valid for the duration of the call.
pub(crate) unsafe fn owned_feature_list(features: *const *const i8) -> Vec<String> {
    if features.is_null() {
        return Vec::new();
    }

    let mut collected = Vec::new();
    let mut index = 0;
    loop {
        // SAFETY: `index` has only advanced past non-null entries, so it is within the
        // null-terminated array this fn's contract describes.
        let slot = unsafe { features.add(index) };
        // SAFETY: `slot` is that in-bounds element, so it is readable.
        let feature = unsafe { *slot };
        if feature.is_null() {
            break;
        }
        collected.push(
            // SAFETY: `feature` is a non-null element, hence a NUL-terminated string per this
            // fn's contract.
            unsafe { CStr::from_ptr(feature) }
                .to_string_lossy()
                .into_owned(),
        );
        index += 1;
    }
    collected
}

/// Read one factory descriptor row into the scan's own vocabulary, refusing a
/// descriptor that claims no stable plugin id.
///
/// # Safety
/// `descriptor` must be a CLAP descriptor whose string fields and feature array satisfy the
/// CLAP contract (null or NUL-terminated strings, null-terminated feature array) and stay valid
/// for the call.
unsafe fn descriptor_metadata(
    descriptor: &clap_sys::plugin::clap_plugin_descriptor,
) -> Result<ClapDescriptorMetadata, ScanError> {
    let metadata = ClapDescriptorMetadata {
        // SAFETY: `name` is a CLAP descriptor string, null or NUL-terminated.
        name: unsafe { owned_c_string(descriptor.name) },
        // SAFETY: `vendor` is a CLAP descriptor string, null or NUL-terminated.
        vendor: unsafe { owned_c_string(descriptor.vendor) },
        // SAFETY: `id` is a CLAP descriptor string, null or NUL-terminated.
        id: unsafe { owned_c_string(descriptor.id) },
        // SAFETY: `version` is a CLAP descriptor string, null or NUL-terminated.
        version: unsafe { owned_c_string(descriptor.version) },
        // SAFETY: `features` is a CLAP null-terminated feature array, or null.
        features: unsafe { owned_feature_list(descriptor.features) },
        parameters: None,
        parameter_metadata_reason: None,
        capabilities: None,
    };
    if metadata.id.is_empty() {
        return Err(ScanError::DescriptorNoStableId);
    }
    Ok(metadata)
}

/// Read the descriptors of every plugin the factory declares. Called with the
/// entry already init'd — the caller is responsible for deinit.
///
/// # Safety
/// `entry_ref` must belong to a loaded CLAP library that stays loaded, with its entry `init`
/// called and `deinit` not yet called, for the whole call.
unsafe fn extract_from_factory(
    entry_ref: &clap_plugin_entry,
) -> Result<Vec<ClapDescriptorMetadata>, ScanError> {
    // SAFETY: `entry_ref` is init'd and its library loaded for this whole call, per this fn's contract.
    let factory = unsafe { plugin_factory(entry_ref) }?;
    // SAFETY: `factory` comes from that live entry, which stays loaded until this fn returns.
    let descriptors = unsafe { factory_plugin_descriptors(factory) }?;
    descriptors
        .into_iter()
        // SAFETY: each descriptor is a live CLAP descriptor from the loaded library, and
        // `collect` consumes the iterator before this fn returns.
        .map(|descriptor| unsafe { descriptor_metadata(descriptor) })
        .collect()
}

#[cfg(test)]
mod instance_metadata_tests {
    use super::*;
    use clap_sys::ext::params::{
        clap_param_info, clap_plugin_params, CLAP_EXT_PARAMS, CLAP_PARAM_IS_AUTOMATABLE,
        CLAP_PARAM_IS_MODULATABLE, CLAP_PARAM_IS_STEPPED,
    };
    use clap_sys::factory::plugin_factory::clap_plugin_factory;
    use clap_sys::host::clap_host;
    use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
    use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};
    use clap_sys::version::CLAP_VERSION;
    use std::ffi::{c_char, c_void, CStr};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    /// Serializes every test that drives the shared CLAP fixture.
    ///
    /// The call counters below are process-wide statics — a C callback has no
    /// other way to report back — and the harness runs tests concurrently, so
    /// two tests creating instances at once make each other's counts
    /// unreadable. Neither resetting nor differencing fixes that on its own:
    /// both race with the other test's increments. One lock does.
    static FIXTURE: Mutex<()> = Mutex::new(());

    /// Take the fixture lock, ignoring poisoning: a failed assertion in another
    /// test is a reported failure already, and turning it into a cascade of
    /// unrelated ones hides which test actually broke.
    fn lock_fixture() -> std::sync::MutexGuard<'static, ()> {
        FIXTURE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    static CREATE_CALLS: AtomicUsize = AtomicUsize::new(0);
    static INIT_CALLS: AtomicUsize = AtomicUsize::new(0);
    static PARAM_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);
    static DESTROY_CALLS: AtomicUsize = AtomicUsize::new(0);
    static ACTIVATE_CALLS: AtomicUsize = AtomicUsize::new(0);

    static TEST_ID: &[u8] = b"org.example.scan-safe\0";
    /// `TEST_ID` as the `&str` the descriptor pass hands the instance pass —
    /// the owned form `owned_c_string` produces, without the C terminator.
    const TEST_PLUGIN_ID: &str = "org.example.scan-safe";
    static TEST_VENDOR: &[u8] = b"Example\0";
    static TEST_VERSION: &[u8] = b"1.0.0\0";
    static TEST_DESCRIPTOR: clap_plugin_descriptor = clap_plugin_descriptor {
        clap_version: CLAP_VERSION,
        id: TEST_ID.as_ptr() as *const c_char,
        name: TEST_ID.as_ptr() as *const c_char,
        vendor: TEST_VENDOR.as_ptr() as *const c_char,
        url: std::ptr::null(),
        manual_url: std::ptr::null(),
        support_url: std::ptr::null(),
        version: TEST_VERSION.as_ptr() as *const c_char,
        description: std::ptr::null(),
        features: std::ptr::null(),
    };

    unsafe extern "C" fn test_parameter_count(_plugin: *const clap_plugin) -> u32 {
        1
    }

    unsafe extern "C" fn test_parameter_info(
        _plugin: *const clap_plugin,
        index: u32,
        info: *mut clap_param_info,
    ) -> bool {
        PARAM_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
        if index != 0 || info.is_null() {
            return false;
        }
        let mut parameter = clap_param_info {
            id: 7,
            flags: CLAP_PARAM_IS_AUTOMATABLE | CLAP_PARAM_IS_MODULATABLE | CLAP_PARAM_IS_STEPPED,
            cookie: std::ptr::null_mut(),
            name: [0; CLAP_NAME_SIZE],
            module: [0; CLAP_PATH_SIZE],
            min_value: -12.0,
            max_value: 12.0,
            default_value: 0.0,
        };
        let name = b"Gain\0";
        let module = b"Dynamics\0";
        // SAFETY: source is a 5-byte literal and the destination a distinct local array of
        // `CLAP_NAME_SIZE` (256) chars, so the copy is in bounds and cannot overlap.
        unsafe {
            std::ptr::copy_nonoverlapping(
                name.as_ptr() as *const c_char,
                parameter.name.as_mut_ptr(),
                name.len(),
            )
        };
        // SAFETY: source is a 9-byte literal and the destination a distinct local array of
        // `CLAP_PATH_SIZE` (1024) chars, so the copy is in bounds and cannot overlap.
        unsafe {
            std::ptr::copy_nonoverlapping(
                module.as_ptr() as *const c_char,
                parameter.module.as_mut_ptr(),
                module.len(),
            )
        };
        // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
        // valid, writable `clap_param_info` out-parameter.
        unsafe { *info = parameter };
        true
    }

    static TEST_PARAMETERS: clap_plugin_params = clap_plugin_params {
        count: Some(test_parameter_count),
        get_info: Some(test_parameter_info),
        get_value: None,
        value_to_text: None,
        text_to_value: None,
        flush: None,
    };

    unsafe extern "C" fn test_unbounded_parameter_info(
        _plugin: *const clap_plugin,
        _index: u32,
        info: *mut clap_param_info,
    ) -> bool {
        if info.is_null() {
            return false;
        }
        // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
        // valid, writable `clap_param_info` out-parameter.
        unsafe {
            *info = clap_param_info {
                id: 8,
                flags: 0,
                cookie: std::ptr::null_mut(),
                name: [b'x' as c_char; CLAP_NAME_SIZE],
                module: [0; CLAP_PATH_SIZE],
                min_value: 0.0,
                max_value: 1.0,
                default_value: 0.5,
            }
        };
        true
    }

    static UNBOUNDED_PARAMETERS: clap_plugin_params = clap_plugin_params {
        count: Some(test_parameter_count),
        get_info: Some(test_unbounded_parameter_info),
        get_value: None,
        value_to_text: None,
        text_to_value: None,
        flush: None,
    };

    unsafe extern "C" fn test_duplicate_parameter_count(_plugin: *const clap_plugin) -> u32 {
        2
    }

    unsafe extern "C" fn test_duplicate_parameter_info(
        _plugin: *const clap_plugin,
        _index: u32,
        info: *mut clap_param_info,
    ) -> bool {
        if info.is_null() {
            return false;
        }
        let mut parameter = clap_param_info {
            id: 9,
            flags: 0,
            cookie: std::ptr::null_mut(),
            name: [0; CLAP_NAME_SIZE],
            module: [0; CLAP_PATH_SIZE],
            min_value: 0.0,
            max_value: 1.0,
            default_value: 0.5,
        };
        let name = b"Duplicate\0";
        // SAFETY: source is a 10-byte literal and the destination a distinct local array of
        // `CLAP_NAME_SIZE` (256) chars, so the copy is in bounds and cannot overlap.
        unsafe {
            std::ptr::copy_nonoverlapping(
                name.as_ptr() as *const c_char,
                parameter.name.as_mut_ptr(),
                name.len(),
            )
        };
        // SAFETY: `info` is non-null (checked above) and CLAP's `get_info` contract makes it a
        // valid, writable `clap_param_info` out-parameter.
        unsafe { *info = parameter };
        true
    }

    static DUPLICATE_PARAMETERS: clap_plugin_params = clap_plugin_params {
        count: Some(test_duplicate_parameter_count),
        get_info: Some(test_duplicate_parameter_info),
        get_value: None,
        value_to_text: None,
        text_to_value: None,
        flush: None,
    };

    unsafe extern "C" fn test_plugin_init(_plugin: *const clap_plugin) -> bool {
        INIT_CALLS.fetch_add(1, Ordering::Relaxed);
        true
    }

    unsafe extern "C" fn test_plugin_destroy(plugin: *const clap_plugin) {
        DESTROY_CALLS.fetch_add(1, Ordering::Relaxed);
        // SAFETY: every plugin these fixtures hand out comes from `Box::into_raw` in a
        // `*_create_plugin` callback, and the scanner calls `destroy` exactly once per instance.
        drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
    }

    unsafe extern "C" fn test_plugin_activate(
        _plugin: *const clap_plugin,
        _sample_rate: f64,
        _min_frames_count: u32,
        _max_frames_count: u32,
    ) -> bool {
        ACTIVATE_CALLS.fetch_add(1, Ordering::Relaxed);
        true
    }

    // ── The capability fixture ──────────────────────────────────────────
    //
    // A plugin that implements `clap.audio-ports` and `clap.gui`: one mono
    // sidechain input port beside a stereo main input, a stereo output, and an
    // editor. Deliberately asymmetric and deliberately not 2/2, so a hardcoded
    // stereo pair cannot pass for a queried answer.

    static AUDIO_PORT_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);
    static GUI_QUERY_CALLS: AtomicUsize = AtomicUsize::new(0);

    unsafe extern "C" fn test_audio_port_count(_plugin: *const clap_plugin, is_input: bool) -> u32 {
        if is_input {
            2
        } else {
            1
        }
    }

    unsafe extern "C" fn test_audio_port_get(
        _plugin: *const clap_plugin,
        index: u32,
        is_input: bool,
        info: *mut clap_audio_port_info,
    ) -> bool {
        AUDIO_PORT_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
        if info.is_null() {
            return false;
        }
        let channel_count = match (is_input, index) {
            (true, 0) => 2,
            (true, 1) => 1,
            (false, 0) => 2,
            _ => return false,
        };
        // SAFETY: `info` is non-null (checked above) and CLAP's audio-ports `get` contract makes
        // it a valid, writable `clap_audio_port_info` out-parameter.
        unsafe {
            *info = clap_audio_port_info {
                id: index,
                name: [0; CLAP_NAME_SIZE],
                flags: 0,
                channel_count,
                port_type: std::ptr::null(),
                in_place_pair: CLAP_INVALID_ID,
            }
        };
        true
    }

    static TEST_AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
        count: Some(test_audio_port_count),
        get: Some(test_audio_port_get),
    };

    /// A `clap.gui` vtable with every callback absent. The scanner must decide
    /// "this plugin has an editor" from the extension being there and must not
    /// call into it, so a fixture that would segfault on any call is the honest
    /// one.
    static TEST_GUI: clap_sys::ext::gui::clap_plugin_gui = clap_sys::ext::gui::clap_plugin_gui {
        is_api_supported: None,
        get_preferred_api: None,
        create: None,
        destroy: None,
        set_scale: None,
        get_size: None,
        can_resize: None,
        get_resize_hints: None,
        adjust_size: None,
        set_size: None,
        set_parent: None,
        set_transient: None,
        suggest_title: None,
        show: None,
        hide: None,
    };

    unsafe extern "C" fn test_plugin_get_extension(
        _plugin: *const clap_plugin,
        extension_id: *const c_char,
    ) -> *const c_void {
        if extension_id.is_null() {
            return std::ptr::null();
        }
        // SAFETY: `extension_id` is non-null (checked above) and CLAP passes a NUL-terminated id.
        let extension_id = unsafe { CStr::from_ptr(extension_id) };
        if extension_id == CLAP_EXT_PARAMS {
            return &raw const TEST_PARAMETERS as *const c_void;
        }
        if extension_id == CLAP_EXT_AUDIO_PORTS {
            return &raw const TEST_AUDIO_PORTS as *const c_void;
        }
        if extension_id == CLAP_EXT_GUI {
            GUI_QUERY_CALLS.fetch_add(1, Ordering::Relaxed);
            return &raw const TEST_GUI as *const c_void;
        }
        std::ptr::null()
    }

    /// A plugin that implements none of the discovery extensions — a legal
    /// CLAP, and the case that must produce honest defaults rather than
    /// silence.
    unsafe extern "C" fn bare_plugin_get_extension(
        _plugin: *const clap_plugin,
        _extension_id: *const c_char,
    ) -> *const c_void {
        std::ptr::null()
    }

    unsafe extern "C" fn test_factory_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
        1
    }

    unsafe extern "C" fn test_factory_descriptor(
        _factory: *const clap_plugin_factory,
        index: u32,
    ) -> *const clap_plugin_descriptor {
        if index == 0 {
            return &raw const TEST_DESCRIPTOR;
        }
        std::ptr::null()
    }

    unsafe extern "C" fn test_factory_create_plugin(
        _factory: *const clap_plugin_factory,
        _host: *const clap_host,
        _plugin_id: *const c_char,
    ) -> *const clap_plugin {
        CREATE_CALLS.fetch_add(1, Ordering::Relaxed);
        Box::into_raw(Box::new(clap_plugin {
            desc: &raw const TEST_DESCRIPTOR,
            plugin_data: std::ptr::null_mut(),
            init: Some(test_plugin_init),
            destroy: Some(test_plugin_destroy),
            activate: Some(test_plugin_activate),
            deactivate: None,
            start_processing: None,
            stop_processing: None,
            reset: None,
            process: None,
            get_extension: Some(test_plugin_get_extension),
            on_main_thread: None,
        }))
    }

    unsafe extern "C" fn bare_factory_create_plugin(
        _factory: *const clap_plugin_factory,
        _host: *const clap_host,
        _plugin_id: *const c_char,
    ) -> *const clap_plugin {
        Box::into_raw(Box::new(clap_plugin {
            desc: &raw const TEST_DESCRIPTOR,
            plugin_data: std::ptr::null_mut(),
            init: Some(test_plugin_init),
            destroy: Some(test_plugin_destroy),
            activate: Some(test_plugin_activate),
            deactivate: None,
            start_processing: None,
            stop_processing: None,
            reset: None,
            process: None,
            get_extension: Some(bare_plugin_get_extension),
            on_main_thread: None,
        }))
    }

    static TEST_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: Some(test_factory_plugin_count),
        get_plugin_descriptor: Some(test_factory_descriptor),
        create_plugin: Some(test_factory_create_plugin),
    };

    static BARE_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: Some(test_factory_plugin_count),
        get_plugin_descriptor: Some(test_factory_descriptor),
        create_plugin: Some(bare_factory_create_plugin),
    };

    unsafe extern "C" fn test_entry_factory(_factory_id: *const c_char) -> *const c_void {
        &raw const TEST_FACTORY as *const c_void
    }

    unsafe extern "C" fn bare_entry_factory(_factory_id: *const c_char) -> *const c_void {
        &raw const BARE_FACTORY as *const c_void
    }

    // ── Multi-plugin bundles ────────────────────────────────────────────
    //
    // CLAP's factory is count/index shaped and a bundle may declare many
    // plugins behind one file. The scanner used to read index 0 and drop the
    // rest, so every plugin after the first was invisible to the browse list.

    static SECOND_TEST_ID: &[u8] = b"org.example.scan-safe-b\0";
    static SECOND_TEST_NAME: &[u8] = b"Second Plugin\0";
    static SECOND_TEST_DESCRIPTOR: clap_plugin_descriptor = clap_plugin_descriptor {
        clap_version: CLAP_VERSION,
        id: SECOND_TEST_ID.as_ptr() as *const c_char,
        name: SECOND_TEST_NAME.as_ptr() as *const c_char,
        vendor: TEST_VENDOR.as_ptr() as *const c_char,
        url: std::ptr::null(),
        manual_url: std::ptr::null(),
        support_url: std::ptr::null(),
        version: TEST_VERSION.as_ptr() as *const c_char,
        description: std::ptr::null(),
        features: std::ptr::null(),
    };

    /// The plugin id the multi-plugin factory was last asked to instantiate, so
    /// a test can prove the instance pass created the plugin it was pointed at
    /// rather than the bundle's first.
    static LAST_CREATED_ID: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

    unsafe extern "C" fn bundle_factory_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
        2
    }

    unsafe extern "C" fn bundle_factory_descriptor(
        _factory: *const clap_plugin_factory,
        index: u32,
    ) -> *const clap_plugin_descriptor {
        match index {
            0 => &raw const TEST_DESCRIPTOR,
            1 => &raw const SECOND_TEST_DESCRIPTOR,
            _ => std::ptr::null(),
        }
    }

    unsafe extern "C" fn bundle_factory_create_plugin(
        _factory: *const clap_plugin_factory,
        _host: *const clap_host,
        plugin_id: *const c_char,
    ) -> *const clap_plugin {
        // SAFETY: the scanner passes the NUL-terminated `CString` it built from the plugin id,
        // alive for this call.
        *LAST_CREATED_ID.lock().unwrap() = unsafe { CStr::from_ptr(plugin_id) }
            .to_string_lossy()
            .into_owned();
        // SAFETY: `test_factory_create_plugin` ignores all three arguments, so null is fine.
        unsafe { test_factory_create_plugin(std::ptr::null(), std::ptr::null(), std::ptr::null()) }
    }

    static BUNDLE_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: Some(bundle_factory_plugin_count),
        get_plugin_descriptor: Some(bundle_factory_descriptor),
        create_plugin: Some(bundle_factory_create_plugin),
    };

    unsafe extern "C" fn bundle_entry_factory(_factory_id: *const c_char) -> *const c_void {
        &raw const BUNDLE_FACTORY as *const c_void
    }

    #[test]
    fn every_plugin_a_bundle_declares_is_read_not_just_the_first() {
        let _fixture = lock_fixture();
        let entry = entry_over(bundle_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and descriptors, with no
        // library to unload.
        let metadata = unsafe { extract_from_factory(&entry) }
            .expect("a two-plugin bundle is a legal bundle, not a scan failure");

        let ids: Vec<&str> = metadata.iter().map(|row| row.id.as_str()).collect();
        assert_eq!(
            ids,
            [TEST_PLUGIN_ID, "org.example.scan-safe-b"],
            "factory order is the order the factory declared, and index 1 must not be dropped"
        );
        assert_eq!(metadata[1].name, "Second Plugin");
    }

    /// The whole point of the fix this pins: a bundle whose factory claims more
    /// plugins than the scanner will walk must be refused by name, not walked
    /// until the worker's deadline kills it.
    #[test]
    fn an_unbounded_bundle_plugin_count_is_refused_rather_than_walked() {
        unsafe extern "C" fn unbounded_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
            u32::MAX
        }
        static UNBOUNDED_FACTORY: clap_plugin_factory = clap_plugin_factory {
            get_plugin_count: Some(unbounded_plugin_count),
            get_plugin_descriptor: Some(bundle_factory_descriptor),
            create_plugin: None,
        };
        unsafe extern "C" fn unbounded_entry_factory(_factory_id: *const c_char) -> *const c_void {
            &raw const UNBOUNDED_FACTORY as *const c_void
        }
        let entry = entry_over(unbounded_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and descriptors, with no
        // library to unload.
        let error = unsafe { extract_from_factory(&entry) }
            .expect_err("an absurd bundle plugin count must fail closed");
        assert!(matches!(error, ScanError::FactoryPluginCountExceedsBounds));
        assert_eq!(
            error.to_string(),
            "CLAP bundle plugin count exceeds scanner bounds"
        );
    }

    /// Instance inspection instantiates the plugin its id names. The id is the
    /// descriptor pass's answer, so the second plugin of a bundle gets its own
    /// parameters rather than the first plugin's.
    #[test]
    fn instance_inspection_creates_the_plugin_its_id_names_not_the_bundles_first() {
        let _fixture = lock_fixture();
        DESTROY_CALLS.store(0, Ordering::Relaxed);
        let entry = entry_over(bundle_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
        let metadata =
            unsafe { extract_instance_metadata_from_factory(&entry, "org.example.scan-safe-b") }
                .expect("inspecting the second plugin of a bundle should succeed");

        assert_eq!(
            *LAST_CREATED_ID.lock().unwrap(),
            "org.example.scan-safe-b",
            "create_plugin must receive the requested plugin's id, not index 0's"
        );
        assert_eq!(
            metadata.parameters.len(),
            1,
            "the requested plugin's parameter contract is the one reported"
        );
        assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn a_bundle_sibling_gets_its_own_registry_id_and_its_own_name() {
        let path = Path::new("/plugins/TwoPlugins.clap");
        let bundle = vec![
            ClapDescriptorMetadata {
                name: "First Plugin".to_string(),
                id: TEST_PLUGIN_ID.to_string(),
                ..ClapDescriptorMetadata::default()
            }
            .into_scanned_descriptor(),
            ClapDescriptorMetadata {
                name: "Second Plugin".to_string(),
                id: "org.example.scan-safe-b".to_string(),
                ..ClapDescriptorMetadata::default()
            }
            .into_scanned_descriptor(),
        ];

        let scanned = scanned_bundle_plugins(path, bundle);

        // The first plugin keeps the path's own id — the one every saved
        // project recorded while the bundle appeared to hold one plugin.
        assert_eq!(scanned[0].id, stable_id(path));
        assert_ne!(scanned[1].id, scanned[0].id);
        assert_eq!(
            scanned[1].id,
            bundle_sibling_id(path, "org.example.scan-safe-b")
        );
        assert_eq!(
            (scanned[0].name.as_str(), scanned[1].name.as_str()),
            ("First Plugin", "Second Plugin"),
            "two plugins in one file cannot both be named after the file"
        );
    }

    /// A descriptor that claims no name falls back to the file stem, which is
    /// what every single-plugin bundle has always shown.
    #[test]
    fn a_plugin_with_no_descriptor_name_keeps_the_file_stem_name() {
        let scanned = scanned_plugin(
            Path::new("/plugins/Bare.clap"),
            ClapDescriptorMetadata::default().into_scanned_descriptor(),
        );

        assert_eq!(scanned.name, "Bare");
    }

    fn entry_over(
        get_factory: unsafe extern "C" fn(*const c_char) -> *const c_void,
    ) -> clap_plugin_entry {
        clap_plugin_entry {
            clap_version: CLAP_VERSION,
            init: None,
            deinit: None,
            get_factory: Some(get_factory),
        }
    }

    #[test]
    fn scanner_creates_initializes_queries_and_destroys_parameter_metadata_without_activation() {
        let _fixture = lock_fixture();
        CREATE_CALLS.store(0, Ordering::Relaxed);
        INIT_CALLS.store(0, Ordering::Relaxed);
        PARAM_QUERY_CALLS.store(0, Ordering::Relaxed);
        DESTROY_CALLS.store(0, Ordering::Relaxed);
        ACTIVATE_CALLS.store(0, Ordering::Relaxed);
        let entry = entry_over(test_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
        let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
            .expect("parameter scan should succeed");

        assert_eq!(CREATE_CALLS.load(Ordering::Relaxed), 1);
        assert_eq!(INIT_CALLS.load(Ordering::Relaxed), 1);
        assert_eq!(PARAM_QUERY_CALLS.load(Ordering::Relaxed), 1);
        assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);
        assert_eq!(ACTIVATE_CALLS.load(Ordering::Relaxed), 0);
        assert_eq!(
            metadata.parameters,
            vec![ScannedParameterDescriptor {
                id: 7,
                name: "Gain".to_string(),
                module: Some("Dynamics".to_string()),
                min_value: -12.0,
                max_value: 12.0,
                default_value: 0.0,
                is_automatable: true,
                is_modulatable: true,
                is_stepped: true,
                is_enum: false,
            }]
        );
    }

    // ── Capabilities are queried, not assumed ───────────────────────────
    //
    // Every indexed plugin used to be published with `num_inputs: 0`,
    // `num_outputs: 0` and `has_custom_ui: false`, hardcoded in `scanned_plugin`
    // and presented to the browse list as fact. These two tests are what fails
    // if that returns: the fixture declares 3 in / 2 out and an editor, and no
    // hardcoded value can produce those numbers.

    #[test]
    fn a_plugin_implementing_the_capability_extensions_reports_its_own_ports_and_editor() {
        let _fixture = lock_fixture();
        AUDIO_PORT_QUERY_CALLS.store(0, Ordering::Relaxed);
        GUI_QUERY_CALLS.store(0, Ordering::Relaxed);
        ACTIVATE_CALLS.store(0, Ordering::Relaxed);
        DESTROY_CALLS.store(0, Ordering::Relaxed);
        let entry = entry_over(test_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
        let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
            .expect("capability scan should succeed");

        // Stereo main plus a mono sidechain in, stereo out: summed from the
        // plugin's own port list, not from any per-plugin assumption.
        assert_eq!(
            metadata.capabilities.audio_channels,
            Some(ScannedAudioChannelCounts {
                inputs: 3,
                outputs: 2
            })
        );
        assert_eq!(metadata.capabilities.has_custom_ui, Some(true));
        assert_eq!(
            AUDIO_PORT_QUERY_CALLS.load(Ordering::Relaxed),
            3,
            "each declared port must be described by the plugin, not assumed"
        );
        assert_eq!(
            GUI_QUERY_CALLS.load(Ordering::Relaxed),
            1,
            "editor support must come from asking the plugin"
        );
        // The isolation shape does not change to buy the answers: the instance
        // is inspected without ever being activated, and it is destroyed inside
        // the worker rather than handed back.
        assert_eq!(ACTIVATE_CALLS.load(Ordering::Relaxed), 0);
        assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);

        let scanned = scanned_plugin(
            Path::new("/plugins/Sidechain.clap"),
            ClapDescriptorMetadata {
                capabilities: Some(metadata.capabilities),
                ..ClapDescriptorMetadata::default()
            }
            .into_scanned_descriptor(),
        );
        assert_eq!(scanned.num_inputs, 3);
        assert_eq!(scanned.num_outputs, 2);
        assert!(scanned.has_custom_ui);
        assert_eq!(scanned.capability_metadata_reason, None);
    }

    #[test]
    fn a_plugin_implementing_neither_extension_gets_defaults_with_a_recorded_reason() {
        // Held even though nothing here reads a counter: this fixture still
        // drives the shared init/destroy callbacks, and a test that perturbs
        // them without the lock breaks the tests that do read them.
        let _fixture = lock_fixture();
        let entry = entry_over(bare_entry_factory);

        // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
        let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
            .expect("a plugin with no extensions is a legal plugin, not a scan failure");

        assert_eq!(metadata.capabilities.audio_channels, None);
        assert_eq!(metadata.capabilities.has_custom_ui, Some(false));

        let scanned = scanned_plugin(
            Path::new("/plugins/Bare.clap"),
            ClapDescriptorMetadata {
                capabilities: Some(metadata.capabilities),
                ..ClapDescriptorMetadata::default()
            }
            .into_scanned_descriptor(),
        );
        assert_eq!(scanned.num_inputs, 0);
        assert_eq!(scanned.num_outputs, 0);
        assert!(!scanned.has_custom_ui);
        assert_eq!(
            scanned.capability_metadata_reason.as_deref(),
            Some(AUDIO_PORTS_EXTENSION_ABSENT_REASON),
            "zeros from a plugin that declares no ports must carry the declaration as their reason"
        );
    }

    /// An inspected instance the worker could not ask about its editor is a
    /// fourth state, and publishing it as the third would throw away the port
    /// counts the worker did measure. `false` here is the wire's only shape for
    /// "no answer", so the reason beside it is the whole of what tells a caller
    /// the field is a default — without it the browse list reads a fabricated
    /// "no editor" and hides a control the runtime host can operate.
    #[test]
    fn an_inspected_plugin_the_scanner_could_not_ask_about_its_editor_says_so() {
        let scanned = scanned_plugin(
            Path::new("/plugins/Unasked.vst3"),
            ClapDescriptorMetadata {
                capabilities: Some(ScannedInstanceCapabilities {
                    audio_channels: Some(ScannedAudioChannelCounts {
                        inputs: 1,
                        outputs: 2,
                    }),
                    has_custom_ui: None,
                }),
                ..ClapDescriptorMetadata::default()
            }
            .into_scanned_descriptor(),
        );

        assert!(!scanned.has_custom_ui);
        assert_eq!(scanned.num_inputs, 1);
        assert_eq!(scanned.num_outputs, 2);
        assert_eq!(
            scanned.capability_metadata_reason.as_deref(),
            Some(EDITOR_SUPPORT_UNQUERIED_REASON),
            "an unasked editor question must be published as a default with its reason, \
             never as a queried absence"
        );
    }

    /// The worker not running at all is a third state, and it may not look like
    /// either of the two above: nothing was measured, so nothing is claimed.
    #[test]
    fn a_plugin_the_scanner_never_inspected_says_so_rather_than_reporting_zeros() {
        let scanned = scanned_plugin(
            Path::new("/plugins/Uninspected.clap"),
            ClapDescriptorMetadata::default().into_scanned_descriptor(),
        );

        assert_eq!(scanned.num_inputs, 0);
        assert_eq!(scanned.num_outputs, 0);
        assert!(!scanned.has_custom_ui);
        assert_eq!(
            scanned.capability_metadata_reason.as_deref(),
            Some(CAPABILITY_METADATA_UNAVAILABLE_REASON)
        );
    }

    /// `count` is a plugin-supplied loop bound, and the worker's deadline is not
    /// a substitute for checking it: a plugin that claims four billion ports
    /// would otherwise be reported as timed out rather than as malformed.
    #[test]
    fn an_unbounded_port_count_is_refused_rather_than_walked() {
        // Held like every other test that drives the shared fixture. Nothing
        // here reads a counter today only because the bound is checked before
        // `test_audio_port_get` is ever called — that ordering is an
        // implementation detail of `audio_channel_count`, and a refactor that
        // moved the check after the first `get` would silently start
        // perturbing `AUDIO_PORT_QUERY_CALLS` under the tests that do read it.
        let _fixture = lock_fixture();
        unsafe extern "C" fn unbounded_port_count(
            _plugin: *const clap_plugin,
            _is_input: bool,
        ) -> u32 {
            u32::MAX
        }
        static UNBOUNDED_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
            count: Some(unbounded_port_count),
            get: Some(test_audio_port_get),
        };

        // SAFETY: the callbacks in `UNBOUNDED_PORTS` never dereference `plugin`, so a null
        // instance stands in for one.
        let error = unsafe { audio_channel_count(std::ptr::null(), &UNBOUNDED_PORTS, true) }
            .expect_err("an absurd port count must fail closed");
        assert!(matches!(error, ScanError::AudioPortCountExceedsBounds));
        assert_eq!(
            error.to_string(),
            "CLAP audio port count exceeds scanner bounds"
        );
    }

    #[test]
    fn scanner_rejects_unbounded_or_duplicate_parameter_metadata() {
        // SAFETY: the callbacks in `UNBOUNDED_PARAMETERS` never dereference `plugin`, so a null
        // instance stands in for one.
        let unbounded =
            unsafe { extract_parameters_from_extension(std::ptr::null(), &UNBOUNDED_PARAMETERS) }
                .expect_err("an unterminated parameter name must fail closed");
        assert!(matches!(
            unbounded,
            ScanError::ParameterText {
                field: ParameterTextField::Name,
                defect: ParameterTextDefect::NotNullTerminated,
            }
        ));
        assert_eq!(
            unbounded.to_string(),
            "CLAP parameter name is not null terminated"
        );

        // SAFETY: the callbacks in `DUPLICATE_PARAMETERS` never dereference `plugin`, so a null
        // instance stands in for one.
        let duplicate =
            unsafe { extract_parameters_from_extension(std::ptr::null(), &DUPLICATE_PARAMETERS) }
                .expect_err("duplicate parameter ids must fail closed");
        assert!(matches!(duplicate, ScanError::ParameterIdsInvalid));
        assert_eq!(
            duplicate.to_string(),
            "CLAP parameter metadata has duplicate or invalid ids"
        );
    }
}
