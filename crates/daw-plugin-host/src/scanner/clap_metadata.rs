use super::error::{ParameterTextDefect, ParameterTextField, ScanError};
use super::limits::{
    parameter_metadata_cost, MAX_SCANNED_AUDIO_CHANNELS, MAX_SCANNED_AUDIO_PORTS,
    MAX_SCANNED_BUNDLE_PLUGINS, MAX_SCANNED_PARAMETER_DESCRIPTORS,
    MAX_SCANNED_PARAMETER_METADATA_BYTES, MAX_SCANNED_PARAMETER_NAME_BYTES,
};
use super::types::{
    ClapDescriptorMetadata, ScannedAudioChannelCounts, ScannedInstance,
    ScannedInstanceCapabilities, ScannedParameterDescriptor,
};
use crate::clap_host::create_host_descriptor;
use crate::clap_module::ClapModule;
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
use std::collections::BTreeSet;
use std::ffi::{CStr, CString};
use std::mem;
use std::path::{Path, PathBuf};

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
pub(super) unsafe fn extract_parameters_from_extension(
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
pub(super) unsafe fn audio_channel_count(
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
pub(super) unsafe fn extract_instance_metadata_from_factory(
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
pub(super) unsafe fn extract_from_factory(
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
