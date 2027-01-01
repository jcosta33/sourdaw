use super::*;
use daw_plugin_host::{HostTransport, HostedPluginRuntime};

const STATE_PLUGIN_ID: &str = "com.sourdaw.harness-tone-state";
const ABSENT: u8 = 1;
const STOPPED: u8 = 2;
const PLAYING: u8 = 4;

fn load(plugin: &InstalledPlugin, id: &str) -> ClapWrapper {
    ClapWrapper::new(plugin.bundle_path.to_str().unwrap(), id, SAMPLE_RATE).unwrap()
}

fn recorded(wrapper: &ClapWrapper) -> (f64, u8) {
    let bytes = wrapper.get_state().unwrap();
    assert_eq!(bytes.len(), 14);
    assert_eq!(&bytes[..5], b"SDTS\x01");
    (
        f64::from_le_bytes(bytes[5..13].try_into().unwrap()),
        bytes[13],
    )
}

fn process(wrapper: &mut ClapWrapper, updates: &[HostParameterUpdate]) -> [f32; BLOCK_FRAMES] {
    let (silent_left, silent_right) = silent_stereo_block();
    let inputs: [&[f32]; 2] = [&silent_left, &silent_right];
    let (mut left, mut right) = silent_stereo_block();
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];
    HostedPluginRuntime::process_with_parameter_updates(
        wrapper,
        &inputs,
        &mut outputs,
        BLOCK_FRAMES,
        updates,
    );
    assert_eq!(left, right);
    left
}

fn timeline(wrapper: &mut ClapWrapper, is_playing: bool) {
    HostedPluginRuntime::set_transport(
        wrapper,
        HostTransport {
            tempo: 120.0,
            time_sig_num: 4,
            time_sig_denom: 4,
            is_playing,
            song_pos_beats: 0.0,
            song_pos_seconds: 0.0,
        },
    );
}

#[test]
fn the_scanner_preserves_original_and_state_order_before_platform_opt_ins() {
    let plugin = InstalledPlugin::create("ordered-state-descriptors");
    let rows = extract_clap_metadata(&plugin.bundle_path).unwrap();
    let mut expected = vec![PLUGIN_ID, STATE_PLUGIN_ID];
    if cfg!(target_os = "linux") {
        expected.push("com.sourdaw.harness-tone-gesture");
    }
    assert_eq!(
        rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
        expected
    );
    for row in rows {
        assert_eq!(category_from_clap_features(&row.features), "effect");
    }

    let mut original = load(&plugin, PLUGIN_ID);
    assert!(original.get_state().unwrap().is_empty());
    timeline(&mut original, true);
    let output = process(&mut original, &[]);
    assert!((peak_abs(&output) - DEFAULT_LEVEL).abs() < 1e-3);
    assert!(original.get_state().unwrap().is_empty());
}

#[test]
fn transport_state_records_absent_stopped_and_playing_without_clearing_history() {
    let plugin = InstalledPlugin::create("sticky-transport-state");
    let mut wrapper = load(&plugin, STATE_PLUGIN_ID);
    let mut sibling = load(&plugin, STATE_PLUGIN_ID);
    assert_eq!(recorded(&wrapper), (f64::from(DEFAULT_LEVEL), 0));

    process(&mut wrapper, &[]);
    assert_eq!(recorded(&wrapper).1, ABSENT);
    timeline(&mut wrapper, false);
    process(&mut wrapper, &[]);
    assert_eq!(recorded(&wrapper).1, ABSENT | STOPPED);
    timeline(&mut wrapper, true);
    process(&mut wrapper, &[]);
    assert_eq!(recorded(&wrapper).1, ABSENT | STOPPED | PLAYING);
    timeline(&mut wrapper, false);
    process(&mut wrapper, &[]);
    assert_eq!(recorded(&wrapper).1, ABSENT | STOPPED | PLAYING);
    assert_eq!(recorded(&sibling), (f64::from(DEFAULT_LEVEL), 0));

    timeline(&mut sibling, true);
    process(&mut sibling, &[]);
    assert_eq!(recorded(&sibling).1, PLAYING);
    timeline(&mut sibling, false);
    process(&mut sibling, &[]);
    assert_eq!(recorded(&sibling).1, PLAYING | STOPPED);
}

#[test]
fn state_restores_level_but_never_restores_or_clears_transport_observations() {
    let plugin = InstalledPlugin::create("restore-level-only");
    let mut source = load(&plugin, STATE_PLUGIN_ID);
    timeline(&mut source, true);
    let updates = [HostParameterUpdate {
        param_id: 0,
        value: 0.625,
        sample_offset: 0,
    }];
    let output = process(&mut source, &updates);
    assert!((peak_abs(&output) - 0.625).abs() < 1e-3);
    let saved = source.get_state().unwrap();
    assert_eq!(recorded(&source), (0.625, PLAYING));

    let mut fresh = load(&plugin, STATE_PLUGIN_ID);
    fresh.set_state(&saved).unwrap();
    assert_eq!(recorded(&fresh), (0.625, 0));
    let output = process(&mut fresh, &[]);
    assert!((peak_abs(&output) - 0.625).abs() < 1e-3);
    assert_eq!(recorded(&fresh), (0.625, ABSENT));

    let mut observed = load(&plugin, STATE_PLUGIN_ID);
    timeline(&mut observed, false);
    process(&mut observed, &[]);
    observed.set_state(&saved).unwrap();
    assert_eq!(recorded(&observed), (0.625, STOPPED));

    let clean = load(&plugin, STATE_PLUGIN_ID).get_state().unwrap();
    source.set_state(&clean).unwrap();
    assert_eq!(recorded(&source), (f64::from(DEFAULT_LEVEL), PLAYING));
}

#[test]
fn malformed_state_is_refused_without_changing_level_or_transport_history() {
    let plugin = InstalledPlugin::create("invalid-state-atomicity");
    let mut wrapper = load(&plugin, STATE_PLUGIN_ID);
    timeline(&mut wrapper, true);
    process(
        &mut wrapper,
        &[HostParameterUpdate {
            param_id: 0,
            value: 0.375,
            sample_offset: 0,
        }],
    );
    let before = wrapper.get_state().unwrap();
    let mut candidate = before.clone();
    candidate[5..13].copy_from_slice(&0.875f64.to_le_bytes());
    candidate[13] = STOPPED;
    let mut invalid = vec![candidate[..13].to_vec(), Vec::new()];
    let mut trailing = candidate.clone();
    trailing.push(0);
    invalid.push(trailing);
    let mut magic = candidate.clone();
    magic[0] = b'X';
    invalid.push(magic);
    let mut version = candidate.clone();
    version[4] = 2;
    invalid.push(version);
    let mut mask = candidate.clone();
    mask[13] = 8;
    invalid.push(mask);
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.01, 1.01] {
        let mut bytes = candidate.clone();
        bytes[5..13].copy_from_slice(&value.to_le_bytes());
        invalid.push(bytes);
    }

    for bytes in invalid {
        assert!(wrapper.set_state(&bytes).is_err(), "accepted {bytes:?}");
        assert_eq!(wrapper.get_state().unwrap(), before);
    }
}
