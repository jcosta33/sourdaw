use super::support::descriptors::{bundle_descriptor, parameter_named};
use crate::scanner::limits::MAX_SCANNED_PARAMETER_METADATA_BYTES;
use crate::scanner::{
    validate_scanned_bundle, validate_scanned_instance, PluginFormat, ScanError,
    ScannedAudioChannelCounts, ScannedInstance, ScannedInstanceCapabilities,
    ScannedParameterDescriptor, MAX_SCANNED_BUNDLE_PLUGINS,
};

#[test]
fn a_bundle_is_valid_up_to_the_plugin_cap_and_refused_one_past_it() {
    let cap = MAX_SCANNED_BUNDLE_PLUGINS as usize;
    assert!(validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap]).is_ok());
    assert!(
        validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap + 1]).is_err()
    );
}

/// A validator refusal is the reason the scan row carries to the renderer,
/// so the variant and its text are pinned together.
#[test]
fn a_refused_helper_answer_names_its_cap_in_the_reason_the_renderer_receives() {
    let cap = MAX_SCANNED_BUNDLE_PLUGINS as usize;
    let refusal = validate_scanned_bundle(PluginFormat::Clap, &vec![bundle_descriptor(); cap + 1])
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
            .map(|id| parameter_named(id, &"m".repeat(if id == 255 { last_name_len } else { 92 })))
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
    let count = |count: u32| instance_with((0..count).map(|id| parameter_named(id, "p")).collect());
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
