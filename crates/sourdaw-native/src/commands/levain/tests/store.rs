use super::super::store::LevainBankStore;
use super::support::*;
use serde_json::json;
use std::sync::Arc;

#[test]
fn a_committed_bank_builds_an_instance_that_sounds_its_sample() {
    let mut store = committed_bank(48_000);

    let mut instance = store
        .build_instance(BANK, 48_000.0)
        .expect("a committed bank builds");
    instance.note_on_with_channel(NOTE, VELOCITY, 0);
    let (left, right) = render(&mut instance, RUN_FRAMES * 4);

    assert!(
        peak(&left) > 0.05 && peak(&right) > 0.05,
        "the built instance rendered silence, so nothing about the bank reached it: \
             left peak {}, right peak {}",
        peak(&left),
        peak(&right)
    );
}

#[test]
fn velocity_fallback_reaches_native_sample_pcm() {
    fn rendered(enable: bool, velocity: u8, silent: bool) -> Vec<f32> {
        let mut store = LevainBankStore::default();
        store.begin(BANK, "strings").unwrap();
        let sample = sine(48_000);
        let sample = if silent {
            vec![0.0; sample.len()]
        } else {
            sample
        };
        store
            .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sample))
            .unwrap();
        let mut layout = one_zone_layout(SAMPLE);
        layout["zones"][0]["loVel"] = json!(96);
        if enable {
            layout["velocityFallback"] = json!(true);
        }
        store
            .commit(BANK, serde_json::from_value(layout).unwrap())
            .unwrap();
        let mut instance = store.build_instance(BANK, 48_000.0).unwrap();
        instance.note_on_with_channel(NOTE, velocity, 0);
        render(&mut instance, RUN_FRAMES * 4).0
    }
    fn sample_delta(enable: bool, velocity: u8) -> f32 {
        let audible = rendered(enable, velocity, false);
        let silent = rendered(enable, velocity, true);
        audible
            .iter()
            .zip(silent)
            .map(|(a, b)| (a - b).abs())
            .fold(0.0_f32, f32::max)
    }
    assert!(sample_delta(true, 32) > 0.001);
    assert!(sample_delta(false, 32) < 0.000001);
    assert!(sample_delta(false, 110) > 0.001);
}

#[test]
fn a_bank_registered_at_one_rate_plays_in_tune_at_another() {
    const ENGINE_RATE: f32 = 48_000.0;
    let mut store = committed_bank(44_100);

    let mut instance = store
        .build_instance(BANK, ENGINE_RATE)
        .expect("a committed bank builds at the engine's rate");
    instance.note_on_with_channel(NOTE, VELOCITY, 0);
    let (left, _right) = render(&mut instance, 48_000);

    // Frames 4800..43200 skip the attack and the tail, so what is measured
    // is the steady part of the sample alone.
    let measured = implied_frequency(&left[4_800..43_200], ENGINE_RATE);
    assert!(
        within_one_percent(measured, 440.0),
        "the resampled bank sounded {measured} Hz, not the authored 440 Hz"
    );
    // What an unconverted build would have sounded: the sampler derives its
    // ratio from the material's declared rate against the engine's, so
    // handing 44.1 kHz material over as 48 kHz material plays it sharp by
    // exactly that ratio.
    let unconverted = 440.0 * 48_000.0 / 44_100.0;
    assert!(
        !within_one_percent(measured, unconverted),
        "the measured {measured} Hz is the unconverted figure {unconverted} Hz, so the \
             conversion did not happen"
    );
}

#[test]
fn a_second_build_at_one_rate_reuses_the_cached_conversion() {
    let mut store = committed_bank(44_100);

    store
        .build_instance(BANK, 48_000.0)
        .expect("the first build converts");
    let first = Arc::clone(
        store.banks[BANK].samples[SAMPLE]
            .resampled
            .get(&48_000)
            .expect("the first build cached its conversion"),
    );
    store
        .build_instance(BANK, 48_000.0)
        .expect("the second build reuses");
    let second = Arc::clone(
        store.banks[BANK].samples[SAMPLE]
            .resampled
            .get(&48_000)
            .expect("the cache survives a second build"),
    );

    assert!(
        Arc::ptr_eq(&first, &second),
        "the second build converted the material again instead of reusing the cache"
    );
}

#[test]
fn an_unknown_bank_refuses_to_build() {
    let refusal = build_refusal(
        &mut LevainBankStore::default(),
        "a bank this process never held must refuse to build",
    );

    assert!(
        refusal.contains(BANK),
        "the refusal must name the bank, got: {refusal}"
    );
}

#[test]
fn an_uncommitted_bank_refuses_to_build() {
    let mut store = LevainBankStore::default();
    store.begin(BANK, "strings").expect("the bank opens");
    store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect("the bank takes its one sample");

    let refusal = build_refusal(&mut store, "a bank with no zone map must refuse to build");

    assert!(
        refusal.contains(BANK),
        "the refusal must name the bank, got: {refusal}"
    );
}

#[test]
fn begin_replaces_an_earlier_bank_under_the_same_key() {
    let mut store = committed_bank(48_000);
    store
        .build_instance(BANK, 48_000.0)
        .expect("the first bank builds");

    store.begin(BANK, "strings").expect("the bank reopens");

    let refusal = build_refusal(
        &mut store,
        "the replacement bank holds no zone map until it commits",
    );
    assert!(
        refusal.contains(BANK),
        "the refusal must name the bank, got: {refusal}"
    );

    store
        .add_sample(BANK, SAMPLE, 48_000.0, 1, &pcm_bytes(&sine(48_000)))
        .expect("the replacement takes its sample");
    store
        .commit(
            BANK,
            serde_json::from_value(one_zone_layout(SAMPLE)).expect("the layout reads"),
        )
        .expect("the replacement commits");
    store
        .build_instance(BANK, 48_000.0)
        .expect("the replacement builds once it is committed");
}

#[test]
fn releasing_a_bank_drops_it_and_a_missing_key_is_not_an_error() {
    let mut store = committed_bank(48_000);

    assert!(
        store.release(BANK),
        "releasing a bank the store holds must report that it was there"
    );

    assert!(
        !store.is_committed(BANK),
        "the released bank is still committed, so nothing was dropped"
    );
    let refusal = build_refusal(&mut store, "a released bank must refuse to build");
    assert!(
        refusal.contains(BANK) && refusal.contains("not registered"),
        "a released bank must refuse as one this process never held, got: {refusal}"
    );
    assert!(
        !store.release(BANK),
        "releasing a key nothing holds must answer false rather than erroring"
    );
}
