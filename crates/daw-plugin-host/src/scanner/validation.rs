use super::error::ScanError;
use super::format::{hex_id_from_digest, plugin_name_from_path, stable_id, PluginFormat};
use super::limits::{
    parameter_metadata_cost, MAX_SCANNED_AUDIO_CHANNELS, MAX_SCANNED_BUNDLE_PLUGINS,
    MAX_SCANNED_PARAMETER_DESCRIPTORS, MAX_SCANNED_PARAMETER_METADATA_BYTES,
    MAX_SCANNED_PARAMETER_NAME_BYTES,
};
use super::types::{
    ScannedDescriptor, ScannedInstance, ScannedInstanceCapabilities, ScannedPlugin,
    AUDIO_PORTS_EXTENSION_ABSENT_REASON, CAPABILITY_METADATA_UNAVAILABLE_REASON,
    EDITOR_SUPPORT_UNQUERIED_REASON,
};
use sha2::{Digest, Sha256};
use std::path::Path;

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
