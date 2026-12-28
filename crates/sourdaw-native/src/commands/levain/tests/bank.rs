use super::super::bank::{
    legato_dynamic_id, legato_transition_type_id, loop_mode_id, LevainBankError, LevainBankLayout,
};
use super::super::store::LevainBankStore;
use super::support::*;

#[test]
fn a_layout_naming_an_unregistered_sample_refuses_to_commit() {
    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");
    store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect("the bank takes its one sample");

    let refusal = store
        .commit(
            BANK,
            serde_json::from_value(one_zone_layout("c4.wav")).expect("the layout reads"),
        )
        .expect_err("a layout naming material the bank never took must refuse");

    assert!(matches!(
        refusal,
        LevainBankError::ZoneSampleNotRegistered { .. }
    ));
    let refusal = refusal.to_string();
    assert_eq!(
        refusal,
        "levain bank 'strings@1' has a zone naming sample 'c4.wav', which is not registered \
             in it"
    );
    assert!(
        refusal.contains("c4.wav") && refusal.contains(BANK),
        "the refusal must name the sample and the bank, got: {refusal}"
    );
}

#[test]
fn a_sample_after_commit_refuses() {
    let mut store = committed_bank(48_000);

    let refusal = store
        .add_sample(BANK, "b3.wav", 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect_err("a committed bank must not take further material");

    assert!(matches!(
        refusal,
        LevainBankError::BankAlreadyCommitted { .. }
    ));
    let refusal = refusal.to_string();
    assert_eq!(
        refusal,
        "levain bank 'strings@1' is already committed; open it again to replace it"
    );
    assert!(
        refusal.contains(BANK),
        "the refusal must name the bank, got: {refusal}"
    );
}

#[test]
fn a_sample_rate_outside_the_accepted_range_refuses() {
    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");

    for rate in [48.0_f64, 1_000_000.0] {
        let refusal = store
            .add_sample(BANK, SAMPLE, rate, 1, &pcm_bytes(&[0.0; 8]))
            .expect_err("a rate outside the accepted range must refuse");
        assert!(matches!(
            refusal,
            LevainBankError::SampleRateOutOfRange { .. }
        ));
        let refusal = refusal.to_string();
        assert_eq!(
            refusal,
            format!(
                "levain bank 'strings@1' sample 'a3.wav': sample rate {rate} Hz lies outside \
                     the 8000 to 192000 Hz this backend converts banks across"
            )
        );
        assert!(
            refusal.contains(SAMPLE) && refusal.contains(&format!("{rate}")),
            "the refusal must name the sample and the rate it read, got: {refusal}"
        );
    }

    store
        .add_sample(BANK, "hi.wav", 192_000.0, 1, &pcm_bytes(&[0.0; 8]))
        .expect("the top of the accepted range is inside it");
}

#[test]
fn an_engine_rate_outside_the_accepted_range_refuses_to_build() {
    let mut store = committed_bank(44_100);

    for rate in [1e10_f32, 1_000.0] {
        let refusal = build_refusal_at(
            &mut store,
            rate,
            "an engine rate outside the accepted range must refuse to build",
        );
        assert!(
            refusal.contains(BANK) && refusal.contains(&format!("{rate}")),
            "the refusal must name the bank and the rate it read, got: {refusal}"
        );
    }

    store
        .build_instance(BANK, 192_000.0)
        .expect("the top of the accepted range is inside it");
}

#[test]
fn a_duplicate_sample_id_refuses() {
    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");
    store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect("the bank takes its one sample");

    let refusal = store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect_err("a second registration under one id must refuse");

    assert!(matches!(refusal, LevainBankError::DuplicateSample { .. }));
    let refusal = refusal.to_string();
    assert_eq!(
        refusal,
        "levain bank 'strings@1' already holds a sample under id 'a3.wav'"
    );
    assert!(
        refusal.contains(BANK) && refusal.contains(SAMPLE),
        "the refusal must name the bank and the sample, got: {refusal}"
    );
}

/// The three string encodings, pair by pair, against the worklet's own
/// tables: `LEGATO_TRANSITION_TYPE_IDS` and `LEGATO_DYNAMIC_IDS` at
/// `src/modules/AudioEngine/worklets/levainProcessor.ts` lines 48-59, and
/// the loop-mode arm of `addZone` at lines 535-543 of the same file.
///
/// A name is what crosses the wire, so a table that shifted by one here
/// would loop a zone the wrong way or pick a neighbouring dynamic layer —
/// audible, and invisible to every case that only ever sends `"none"`.
#[test]
fn the_string_encodings_match_the_worklets_own_tables() {
    assert_eq!(loop_mode_id("none"), 0);
    assert_eq!(loop_mode_id("forward"), 1);
    assert_eq!(loop_mode_id("pingpong"), 2);
    assert_eq!(
        loop_mode_id("sideways"),
        0,
        "an unknown loop mode is no loop"
    );

    assert_eq!(legato_transition_type_id("slurred"), 0);
    assert_eq!(legato_transition_type_id("portamento"), 1);
    assert_eq!(
        legato_transition_type_id("glissando"),
        0,
        "an unknown transition type is slurred"
    );

    assert_eq!(legato_dynamic_id("pp"), 0);
    assert_eq!(legato_dynamic_id("p"), 1);
    assert_eq!(legato_dynamic_id("mp"), 2);
    assert_eq!(legato_dynamic_id("mf"), 3);
    assert_eq!(legato_dynamic_id("f"), 4);
    assert_eq!(legato_dynamic_id("ff"), 5);
    assert_eq!(legato_dynamic_id("fff"), 0, "an unknown dynamic is pp");
}

#[test]
fn a_transition_microphone_identity_survives_the_native_layout_and_builds() {
    let mut layout_value = one_zone_layout(SAMPLE);
    layout_value["numMics"] = serde_json::json!(2);
    layout_value["legatoTransitions"] = serde_json::json!([
        {
            "sampleId": SAMPLE,
            "interval": 2,
            "transitionType": "slurred",
            "dynamic": "mf",
            "crossfadeOutMs": 20.0,
            "micId": 1
        },
        {
            "sampleId": SAMPLE,
            "interval": 2,
            "transitionType": "slurred",
            "dynamic": "mf",
            "crossfadeOutMs": 20.0
        }
    ]);
    let layout: LevainBankLayout = serde_json::from_value(layout_value)
        .expect("a layout with mic-tagged and shared transitions reads");

    assert_eq!(layout.legato_transitions[0].mic_id, Some(1));
    assert_eq!(
        layout.legato_transitions[1].mic_id, None,
        "an untagged transition stays shared"
    );

    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");
    store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect("the bank takes its one sample");
    store.commit(BANK, layout).expect("the layout commits");
    store
        .build_instance(BANK, 48_000.0)
        .expect("the native instance accepts a mic-tagged transition");
}
