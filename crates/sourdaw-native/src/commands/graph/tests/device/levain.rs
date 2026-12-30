use crate::block_on_test;
use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, midi_batch, note_at, sample_pool, strip_state, strip_with_device,
    MIDI_PROBABILITY_SEED,
};
use crate::commands::levain::LevainBankStore;
use crate::state::AppState;
use serde_json::json;

/// A Levain naming no bank at all refuses a contributing strip, and the
/// refusal names the device.
///
/// The engine has a Levain body (`PluginCore::Levain`), so this is not the
/// unrecognised-type refusal above: the type resolves, and what stops the
/// splice is that a sampler needs a bank and this device names none. A body
/// built without one would render silence, so the mapper refuses rather
/// than splicing a mute device onto a strip the mix needs.
///
/// The reason has to name the device, or a project with several samplers
/// reads as one unlocatable refusal.
#[test]
fn a_levain_device_without_a_bank_key_is_refused_naming_the_device() {
    let refusal = map_unbound_batch(
        &batch(strip_with_device("d-levain", "levain", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a sampler naming no bank must refuse a contributing strip");

    assert!(
        refusal.contains("d-levain") && refusal.contains("sample bank"),
        "the refusal must name the device and the bank it is missing, got: {refusal}"
    );
}

/// A Levain naming a bank this process does not hold refuses, and the
/// refusal names the bank.
///
/// The key is what the renderer staged its material under, so naming it
/// back is the whole of what makes an unregistered bank diagnosable: the
/// alternative is a project that refuses without saying which of its
/// instruments never arrived.
#[test]
fn a_levain_device_naming_an_unknown_bank_is_refused_naming_the_bank() {
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip", "trackId": "t1", "name": "Lead",
            "state": strip_state(1.0),
            "devices": [{
                "id": "d-levain", "type": "levain", "bypassed": false,
                "parameterValues": {}, "sampleBankKey": "strings@1"
            }],
            "honorMuted": true, "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a sampler naming a bank nothing registered must refuse");

    assert!(
        refusal.contains("d-levain") && refusal.contains("strings@1"),
        "the refusal must name the device and the bank it could not find, got: {refusal}"
    );
}

/// A Levain naming a committed bank builds, and the strip reports it.
///
/// The end of the seam this slice opens: the bank crosses through the three
/// command bodies, the mapper resolves the device's `sampleBankKey` against
/// the store they filled, and the device appears in the realized chain. A
/// build that refused anywhere along that path would leave the device out
/// of the report under the degradation law, so the report is what the
/// claim rests on.
#[test]
fn a_levain_device_naming_a_committed_bank_builds_its_strip() {
    const BANK: &str = "strings@1";
    let state = AppState::default();
    block_on_test(crate::commands::levain::begin_levain_bank(
        BANK.to_string(),
        "strings".to_string(),
        &state,
    ))
    .expect("the bank opens");
    block_on_test(crate::commands::levain::register_levain_sample(
        BANK.to_string(),
        "a3.wav".to_string(),
        48_000.0,
        1,
        vec![0u8; 4 * 4_800],
        &state,
    ))
    .expect("the bank takes its sample");
    block_on_test(crate::commands::levain::commit_levain_bank(
        BANK.to_string(),
        json!({
            "zones": [{
                "sampleId": "a3.wav", "articulationId": 0, "rootNote": 69,
                "loKey": 0, "hiKey": 127, "loVel": 0, "hiVel": 127,
                "rrPos": 0, "rrLen": 1, "micId": 0, "isRelease": false,
                "loopMode": "none", "loopStart": 0, "loopEnd": 0, "loopCrossfade": 0,
                "gainDb": 0.0, "attack": 0.0, "decay": 0.0, "sustain": 1.0, "release": 0.05
            }],
            "legatoTransitions": [],
            "numArticulations": 1,
            "numMics": 1
        }),
        &state,
    ))
    .expect("the bank commits");

    let mut banks = state.levain_banks.lock().expect("the bank lock opens");
    let mapped = map_batch(
        &batch(json!([{
            "kind": "create-track-strip", "trackId": "t1", "name": "Lead",
            "state": strip_state(1.0),
            "devices": [{
                "id": "d-levain", "type": "levain", "bypassed": false,
                "parameterValues": { "master_gain": 0.5 },
                "sampleBankKey": BANK
            }],
            "honorMuted": true, "contributesAudio": true
        }])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &mut HostedInstances::default(),
        &mut AttachedCrumbs::default(),
        &mut banks,
    )
    .expect("a sampler naming a committed bank must build");

    assert_eq!(
        mapped.reports[0].device_ids,
        vec!["d-levain".to_string()],
        "the sampler must be in the realized chain, not degraded out of it"
    );
}

/// Interleaved f32 LE bytes of a mono 440 Hz tone, so a bank built from it
/// is audible rather than a committed run of zeros.
fn levain_tone_pcm(frames: usize, rate: f32) -> Vec<u8> {
    (0..frames)
        .flat_map(|frame| {
            let phase = std::f32::consts::TAU * 440.0 * (frame as f32) / rate;
            ((phase.sin() * 0.5).to_le_bytes()).to_vec()
        })
        .collect()
}

/// A state holding one committed single-zone Levain bank under `bank_key`,
/// staged through the three command bodies exactly as the renderer stages
/// one.
fn state_holding_a_committed_levain_bank(bank_key: &str, rate: f32) -> AppState {
    let state = AppState::default();
    block_on_test(crate::commands::levain::begin_levain_bank(
        bank_key.to_string(),
        "strings".to_string(),
        &state,
    ))
    .expect("the bank opens");
    block_on_test(crate::commands::levain::register_levain_sample(
        bank_key.to_string(),
        "a3.wav".to_string(),
        f64::from(rate),
        1,
        levain_tone_pcm(4_800, rate),
        &state,
    ))
    .expect("the bank takes its sample");
    block_on_test(crate::commands::levain::commit_levain_bank(
        bank_key.to_string(),
        json!({
            "zones": [{
                "sampleId": "a3.wav", "articulationId": 0, "rootNote": 69,
                "loKey": 0, "hiKey": 127, "loVel": 0, "hiVel": 127,
                "rrPos": 0, "rrLen": 1, "micId": 0, "isRelease": false,
                "loopMode": "none", "loopStart": 0, "loopEnd": 0, "loopCrossfade": 0,
                "gainDb": 0.0, "attack": 0.0, "decay": 0.0, "sustain": 1.0, "release": 0.05
            }],
            "legatoTransitions": [],
            "numArticulations": 1,
            "numMics": 1
        }),
        &state,
    ))
    .expect("the bank commits");
    state
}

/// An offline render maps a Levain against the bank store this process
/// holds, not an empty one.
///
/// The offline seam and the mapping seam run in the same process over the
/// same state, so a bank the renderer staged and committed is one both must
/// see. While the offline seam substituted an empty store, the mapping
/// probe reported a device naming that bank as built and the render of the
/// identical batch refused it as unregistered: same process, same batch,
/// two answers, and an export that dropped the instrument the probe had
/// just admitted.
#[test]
fn an_offline_levain_render_maps_against_the_process_bank_store() {
    const SAMPLE_RATE: f32 = 48_000.0;
    const FRAMES: usize = 1_440;
    const BANK: &str = "strings@1";

    let state = state_holding_a_committed_levain_bank(BANK, SAMPLE_RATE);
    let sounding = midi_batch(json!([
        {
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-levain", "type": "levain", "bypassed": false,
                           "parameterValues": {}, "sampleBankKey": BANK } ],
            "honorMuted": true,
            "contributesAudio": true
        },
        {
            "kind": "schedule-midi",
            "trackId": "t1",
            "deviceId": "d-levain",
            "probabilitySeed": MIDI_PROBABILITY_SEED,
            "notes": [ note_at(0.0, 69, 0) ],
        }
    ]));

    // `GraphCommand` carries no `Debug`, so the refusal is taken by
    // pattern rather than `expect_err`.
    let Err(refusal) = map_offline_batch(
        &sounding,
        &sample_pool(),
        &mut LevainBankStore::default(),
        SAMPLE_RATE,
        &mut HostedInstances::default(),
    ) else {
        panic!("a store holding no bank must refuse the device");
    };
    let refusal = refusal.to_string();
    assert!(
        refusal.contains("d-levain") && refusal.contains(BANK),
        "the refusal must name the device and the bank it could not find, got: {refusal}"
    );

    let mut banks = state.levain_banks.lock().expect("the bank lock opens");
    assert!(
        map_offline_batch(
            &sounding,
            &sample_pool(),
            &mut banks,
            SAMPLE_RATE,
            &mut HostedInstances::default()
        )
        .is_ok(),
        "the committed bank this process holds must build the device"
    );

    let rendered = render_offline_batch(&sounding, &sample_pool(), &mut banks, FRAMES, SAMPLE_RATE)
        .expect("the batch renders offline against the process store");
    assert!(
        rendered.iter().any(|sample| sample.abs() > 0.001),
        "the render against the committed bank is silent, so the sampler sounded nothing"
    );
}

/// A Levain on a silent strip drops out of the chain instead of refusing
/// the batch.
///
/// The degradation law is what keeps a project loadable while its hosting
/// is unfinished: a strip nothing listens to is not short of anything when
/// a device goes missing from it, so the batch builds and the strip reports
/// the chain it really realized. Without this a single saved Levain on a
/// muted track would refuse the whole graph batch.
#[test]
fn a_levain_on_a_silent_strip_degrades_out_of_the_realized_chain() {
    let mapped = map_unbound_batch(
        &batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T",
              "state": strip_state(1.0),
              "devices": [
                  { "id": "d-levain", "type": "levain", "bypassed": false,
                    "parameterValues": {} },
                  { "id": "d-knead", "type": "knead", "bypassed": false,
                    "parameterValues": {} }
              ],
              "honorMuted": true, "contributesAudio": false }
        ])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a silent strip carrying a bankless sampler must still build");

    assert_eq!(
        mapped.reports[0].device_ids,
        vec!["d-knead".to_string()],
        "the sampler must be visibly absent from the realized chain, not silently spliced in"
    );
}
