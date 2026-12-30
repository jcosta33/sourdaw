//! The VST3 descriptor extractor: what a scan learns about a VST3 bundle.
//!
//! Two entry points, matching the two the scan worker registry asks every format
//! for. [`extract_vst3_metadata`] reads the bundle's own description of itself;
//! [`extract_vst3_instance_metadata`] creates one live, *unactivated* instance
//! and asks it. Both run only inside the bounded scan worker, because both can
//! end up executing the plugin's code.

use crate::scanner::{
    PluginFormat, ScannedAudioChannelCounts, ScannedDescriptor, ScannedInstance,
    ScannedInstanceCapabilities, ScannedParameterDescriptor,
};
use crate::vst3_class_id::normalized_class_id;
use crate::vst3_module::{factory_info, ModuleError, Vst3Module};
use crate::vst3_module_info::{parse_module_info, ModuleInfo};
use crate::vst3_wrapper::{format_class_id, read_parameters, Vst3Error, Vst3Instance};
use std::path::Path;
use vst3::ComPtr;
use vst3::Steinberg::Vst::{BusDirections_, BusInfo, IComponentTrait, MediaTypes_};
use vst3::Steinberg::{
    int32, kResultOk, IPluginFactory, IPluginFactory2, IPluginFactory2Trait, IPluginFactoryTrait,
};

/// The most audio buses, per direction, the scanner will walk on one plugin.
///
/// `getBusCount` is a plugin-supplied `int32`, so it is an untrusted loop bound.
/// Real plugins declare a handful; one returning `int32::MAX` would otherwise
/// hold the worker inside a two-billion-iteration walk until its deadline killed
/// it, and would then report as broken rather than as unusual.
const MAX_SCANNED_AUDIO_BUSES: int32 = 64;

/// The category string VST3 gives an audio processing class.
const AUDIO_MODULE_CLASS: &str = "Audio Module Class";

/// Why a VST3 scan pass could not describe or inspect a bundle.
#[derive(Debug)]
pub enum Vst3ScanError {
    /// The bundle's module could not be opened.
    Module(ModuleError),
    /// The factory lists no audio module class.
    NoAudioModuleClass,
    /// The described class could not be instantiated.
    Instance(Vst3Error),
}

impl std::fmt::Display for Vst3ScanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Module(error) => write!(f, "{error}"),
            Self::NoAudioModuleClass => f.write_str("VST3 bundle declares no audio module class"),
            Self::Instance(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for Vst3ScanError {}

impl From<ModuleError> for Vst3ScanError {
    fn from(error: ModuleError) -> Self {
        Self::Module(error)
    }
}

impl From<Vst3Error> for Vst3ScanError {
    fn from(error: Vst3Error) -> Self {
        Self::Instance(error)
    }
}

/// What a VST3 bundle says about one of its plugin classes.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Vst3DescriptorMetadata {
    pub vendor: String,
    /// The class CID as 32 hex characters — VST3's move-survivable identity.
    pub class_id: String,
    pub version: String,
    pub sub_categories: Vec<String>,
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    pub parameter_metadata_reason: Option<String>,
    pub capabilities: Option<ScannedInstanceCapabilities>,
}

impl Vst3DescriptorMetadata {
    /// The VST3 extractor's half of the seam: VST3 descriptor facts rendered in
    /// the scan's own vocabulary.
    pub fn into_scanned_descriptor(self) -> ScannedDescriptor {
        ScannedDescriptor {
            format: PluginFormat::Vst3.wire_name().to_string(),
            // VST3's bundle description carries no per-plugin display name the
            // extractor reads today, so the file stem stays the name — which is
            // also correct for a format whose bundles hold one audio class.
            name: None,
            category: category_from_vst3_sub_categories(&self.sub_categories),
            vendor: self.vendor,
            descriptor_id: self.class_id,
            version: self.version,
            parameters: self.parameters,
            parameter_metadata_reason: self.parameter_metadata_reason,
            capabilities: self.capabilities,
        }
    }
}

/// Map a VST3 sub-category list onto the category string the browser routes on.
///
/// Routing is the reason this exists: the plugin browser sends an instrument
/// down a different path from an effect, so reporting every plugin as an effect
/// puts instruments in the wrong place.
///
/// `Instrument` wins over a co-listed effect sub-category, matching the CLAP
/// extractor's rule and for the same reason: a plugin that both synthesises and
/// processes is an instrument as far as routing goes. VST3 declares no MIDI-only
/// category at all, so nothing maps to `note-effect` — a plugin that is one
/// declares itself an instrument, and that is the answer carried through rather
/// than a guess made here.
pub fn category_from_vst3_sub_categories(sub_categories: &[String]) -> String {
    let has = |needle: &str| {
        sub_categories
            .iter()
            .any(|category| category.eq_ignore_ascii_case(needle))
    };

    if has("Instrument") {
        return "instrument".to_string();
    }
    if has("Analyzer") {
        return "analyzer".to_string();
    }
    "effect".to_string()
}

/// Read a bundle's descriptor.
///
/// The bundle's own class-description metadata is preferred: it answers the same
/// question by reading the description, with the plugin's code never entering
/// any process. Only a bundle that ships none — or ships one that describes no
/// plugin class — is loaded to be asked.
///
/// # Safety
/// May load and call into a native VST3 module. Bounded scan worker only.
pub fn extract_vst3_metadata(path: &Path) -> Result<Vst3DescriptorMetadata, Vst3ScanError> {
    if let Some(metadata) = read_metadata_from_module_info(path) {
        return Ok(metadata);
    }
    read_metadata_from_module(path)
}

/// The largest class-description metadata this scan will read.
///
/// The metadata is a list of class descriptions written by the SDK's generator;
/// a real one is kilobytes. The bound is here because the metadata is untrusted
/// input sitting inside a plugin bundle, and a scan that reads it whole would
/// size the scanner's memory from whatever a bundle chooses to put there.
/// Generous enough that no honest bundle meets it.
const MAX_MODULE_INFO_BYTES: u64 = 4 * 1024 * 1024;

fn read_metadata_from_module_info(bundle: &Path) -> Option<Vst3DescriptorMetadata> {
    crate::vst3_module::module_info_paths(bundle)
        .iter()
        .filter(|candidate| has_no_symlink_components_under(bundle, candidate))
        .filter_map(|candidate| read_bounded(candidate).ok())
        .filter_map(|source| parse_module_info(&source).ok())
        .find_map(|info| first_audio_module_class(&info))
}

fn has_no_symlink_components_under(bundle: &Path, candidate: &Path) -> bool {
    let Ok(relative) = candidate.strip_prefix(bundle) else {
        return false;
    };
    let mut current = bundle.to_path_buf();
    for component in relative.components() {
        let std::path::Component::Normal(part) = component else {
            return false;
        };
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => return false,
            Ok(_) => {}
            Err(_) => return false,
        }
    }
    true
}

#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;

    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(windows)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if file.metadata()?.file_type().is_symlink() {
        return Err(std::io::Error::other("refusing symlinked moduleinfo.json"));
    }
    Ok(file)
}

#[cfg(not(any(unix, windows)))]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

/// Read at most [`MAX_MODULE_INFO_BYTES`] of a file as UTF-8.
///
/// A file at the ceiling is truncated rather than refused, and the truncated text
/// then fails to parse — which is the same outcome as any other unreadable
/// description, and sends the caller to the module load path.
fn read_bounded(path: &Path) -> std::io::Result<String> {
    use std::io::Read;

    let mut source = String::new();
    open_no_follow(path)?
        .take(MAX_MODULE_INFO_BYTES)
        .read_to_string(&mut source)?;
    Ok(source)
}

fn first_audio_module_class(info: &ModuleInfo) -> Option<Vst3DescriptorMetadata> {
    let class = info.audio_module_classes().next()?;
    // Through the same conversion the load path uses. A side-car file that names
    // something which is not a class id describes no loadable plugin, and
    // publishing it anyway moves the failure from the scan to the moment a user
    // tries to open it.
    let class_id = normalized_class_id(&class.cid).ok()?;
    Some(Vst3DescriptorMetadata {
        vendor: fallback(&class.vendor, &info.factory_info.vendor),
        class_id,
        version: class.version.clone(),
        sub_categories: class.sub_categories.clone(),
        parameters: None,
        parameter_metadata_reason: None,
        capabilities: None,
    })
}

fn read_metadata_from_module(bundle: &Path) -> Result<Vst3DescriptorMetadata, Vst3ScanError> {
    let module = Vst3Module::open(bundle)?;
    first_audio_module_class_of_factory(module.factory()).ok_or(Vst3ScanError::NoAudioModuleClass)
}

/// The first audio module class a factory lists, read through `getClassInfo2`.
///
/// `getClassInfo2` is what carries the vendor, version and sub-categories the
/// browser needs; `getClassInfo` carries none of them, so a factory too old to
/// answer it yields a class this scan cannot describe.
fn first_audio_module_class_of_factory(
    factory: &ComPtr<IPluginFactory>,
) -> Option<Vst3DescriptorMetadata> {
    let vendor = factory_info(factory)
        .map(|info| read_char8(&info.vendor))
        .unwrap_or_default();

    // `getClassInfo2` lives on `IPluginFactory2`. A factory too old to answer
    // that interface carries no vendor, version or sub-categories at all, so
    // there is nothing to describe the class with.
    let factory2 = factory.cast::<IPluginFactory2>()?;

    // SAFETY: `factory2` is a cast of the caller's live factory reference.
    let count = unsafe { factory2.countClasses() };
    for index in 0..count {
        // SAFETY: `PClassInfo2` is plain C data (integers and char arrays), for
        // which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo2 = unsafe { std::mem::zeroed() };
        // SAFETY: `factory2` is live (above); `info` is a writable local and
        // `index < count`.
        let result = unsafe { factory2.getClassInfo2(index, &mut info) };
        if result != kResultOk {
            continue;
        }
        if read_char8(&info.category) != AUDIO_MODULE_CLASS {
            continue;
        }
        return Some(Vst3DescriptorMetadata {
            vendor: fallback(&read_char8(&info.vendor), &vendor),
            class_id: format_class_id(&info.cid),
            version: read_char8(&info.version),
            sub_categories: split_sub_categories(&read_char8(&info.subCategories)),
            parameters: None,
            parameter_metadata_reason: None,
            capabilities: None,
        });
    }
    None
}

/// Create one live-but-unactivated VST3 instance, read its parameter contract
/// and its bus declaration, and destroy it. The app process never receives it.
///
/// # Safety
/// Calls third-party VST3 entry points and must only run in the bounded scan
/// worker.
pub fn extract_vst3_instance_metadata(path: &Path) -> Result<ScannedInstance, Vst3ScanError> {
    let descriptor = extract_vst3_metadata(path)?;
    let instance = Vst3Instance::open(path, &descriptor.class_id)?;

    let parameters = instance
        .controller()
        .map(read_parameters)
        .unwrap_or_default()
        .into_iter()
        .map(scanned_parameter)
        .collect();

    Ok(ScannedInstance {
        parameters,
        capabilities: vst3_instance_capabilities(audio_channel_counts(&instance)),
    })
}

/// What one inspected VST3 instance can and cannot be asked.
///
/// Buses are declared on `IComponent` itself, so a plugin inspected at all
/// answered that; there is no optional extension to be absent, which is what the
/// `None` audio-channels case records for CLAP.
///
/// The editor question has no such answer here. VST3 offers only `createView`,
/// an editor call that must run on the shell's UI thread against a real window
/// host, and the bounded scan worker is neither — so the scanner does not ask,
/// and the runtime host asks the plugin when it loads. `None` says that; a
/// `Some(false)` would claim the plugin has no editor and hide the control that
/// opens the one it has.
fn vst3_instance_capabilities(
    audio_channels: ScannedAudioChannelCounts,
) -> ScannedInstanceCapabilities {
    ScannedInstanceCapabilities {
        audio_channels: Some(audio_channels),
        has_custom_ui: None,
    }
}

/// A scanned parameter descriptor from a live parameter.
///
/// `is_modulatable` is false because VST3 has no per-note modulation flag.
/// `stepCount` is what VST3 uses to say a parameter is stepped, and `kIsList`
/// marks a list of named choices, which is this field's enum.
fn scanned_parameter(parameter: crate::params::PluginParameter) -> ScannedParameterDescriptor {
    ScannedParameterDescriptor {
        id: parameter.id,
        name: parameter.name,
        module: None,
        min_value: parameter.min_value,
        max_value: parameter.max_value,
        default_value: parameter.default_value,
        is_automatable: parameter.is_automatable,
        is_modulatable: false,
        is_stepped: parameter.step_count > 0,
        is_enum: parameter.is_list,
    }
}

/// Total channels across a component's audio buses, per direction.
fn audio_channel_counts(instance: &Vst3Instance) -> ScannedAudioChannelCounts {
    ScannedAudioChannelCounts {
        inputs: bus_channel_total(instance, BusDirections_::kInput as int32),
        outputs: bus_channel_total(instance, BusDirections_::kOutput as int32),
    }
}

fn bus_channel_total(instance: &Vst3Instance, direction: int32) -> u32 {
    let component = instance.component();
    // SAFETY: `component` comes from the live `instance`, which stays initialised
    // for this call.
    let reported = unsafe { component.getBusCount(MediaTypes_::kAudio as int32, direction) };
    let count = reported.min(MAX_SCANNED_AUDIO_BUSES);
    (0..count)
        .filter_map(|index| {
            // SAFETY: `BusInfo` is plain C data (integers and a char array), for
            // which all-zero bytes are a valid value.
            let mut info: BusInfo = unsafe { std::mem::zeroed() };
            // SAFETY: `component` is live (above); `info` is a writable local.
            let result = unsafe {
                component.getBusInfo(MediaTypes_::kAudio as int32, direction, index, &mut info)
            };
            if result != kResultOk {
                return None;
            }
            u32::try_from(info.channelCount).ok()
        })
        .sum()
}

/// VST3 writes sub-categories as one pipe-separated string in `PClassInfo2`.
pub(crate) fn split_sub_categories(value: &str) -> Vec<String> {
    value
        .split('|')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(str::to_string)
        .collect()
}

fn read_char8(value: &[std::ffi::c_char]) -> String {
    let bytes: Vec<u8> = value
        .iter()
        .take_while(|byte| **byte != 0)
        .map(|byte| *byte as u8)
        .collect();
    String::from_utf8_lossy(&bytes).trim().to_string()
}

/// The class's own answer when it has one, the factory's otherwise. A class that
/// names no vendor is described by the bundle that ships it.
fn fallback(preferred: &str, alternative: &str) -> String {
    if preferred.trim().is_empty() {
        return alternative.trim().to_string();
    }
    preferred.trim().to_string()
}

#[cfg(test)]
mod tests;
