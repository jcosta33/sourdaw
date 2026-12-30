use super::support::*;

/// The fallback's arming window, pinned at both ends.
///
/// `clear_zones` is the only writer that arms it and `build_zone_map` the
/// only one that disarms it, so the tone covers the interval between "a
/// sample load has begun" and "zones exist" — and nothing wider. A bare
/// engine is *outside* that window and must render digital silence.
///
/// Arming at construction instead was tried and rejected: it makes an
/// engine that never began a load sing a sine where the instrument's real
/// content belongs, which is audible garbage that reads as working. The
/// two halves are asserted together so neither can be "fixed" alone.
#[test]
fn the_fallback_is_armed_by_clear_zones_and_not_by_construction() {
    let mut bare = LevainEngine::new(SAMPLE_RATE, 8);
    bare.note_on(60, 100);
    let bare_level = rms(&render(&mut bare, 24));
    assert_eq!(
        bare_level, 0.0,
        "an engine that never began a sample load rendered RMS {bare_level:e}; \
         if the fallback is now armed at construction, note that a sine tone is \
         not a stand-in for missing sample content"
    );

    let mut loading = LevainEngine::new(SAMPLE_RATE, 8);
    loading.clear_zones();
    loading.note_on(60, 100);
    let loading_level = rms(&render(&mut loading, 24));
    assert!(
        loading_level > 1.0e-3,
        "once a load has begun the fallback must cover it, got RMS {loading_level:e}"
    );
}

#[test]
fn published_sample_banks_are_shared_without_copying_pcm_between_engines() {
    let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
    owner.begin_sample_bank("violin");
    assert_eq!(
        owner.add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE),
        Some(0)
    );
    owner
        .build_zone_map(0, 0)
        .expect("empty test zone map should build");
    assert!(owner.publish_sample_bank("levain-test-shared-bank"));
    assert!(owner.commit_sample_bank());

    let mut follower = LevainEngine::new(SAMPLE_RATE, 8);
    follower.begin_sample_bank("violin");
    assert!(follower.attach_sample_bank("levain-test-shared-bank"));
    follower
        .build_zone_map(0, 0)
        .expect("empty test zone map should build");
    assert!(follower.commit_sample_bank());

    assert!(std::sync::Arc::ptr_eq(
        &owner.sample_pool,
        &follower.sample_pool
    ));
    assert_eq!(owner.sample_bank_bytes(), 64 * std::mem::size_of::<f32>());
    assert_eq!(follower.sample_bank_bytes(), owner.sample_bank_bytes());
    assert_eq!(owner.add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE), None);

    owner.set_param("master_gain", 0.2);
    assert_eq!(owner.master_gain, 0.2);
    assert_eq!(follower.master_gain, 0.8);
}

#[test]
fn shared_sample_bank_registry_does_not_retain_unused_pcm() {
    {
        let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
        owner.begin_sample_bank("violin");
        owner
            .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        assert!(owner.publish_sample_bank("levain-test-weak-bank"));
    }

    let mut fresh = LevainEngine::new(SAMPLE_RATE, 8);
    assert!(!fresh.attach_sample_bank("levain-test-weak-bank"));
    assert_eq!(fresh.sample_bank_bytes(), 0);
}

#[test]
fn a_commit_refuses_while_the_retired_slot_is_occupied_and_leaves_the_bank_staged() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.begin_sample_bank("violin");
    engine
        .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
        .expect("sample should fit the staging bank");
    engine
        .build_zone_map(0, 0)
        .expect("empty test zone map should build");
    // `begin_sample_bank` always empties the slot, so only a bank retired
    // after the begin can occupy it: stand one in directly.
    engine.retired_bank = Some(RetiredBank {
        _zone_map: ZoneMap::new(),
        open_sample: None,
        _zone_tables: None,
        sample_pool: None,
        draining: None,
        _legato_transitions: LegatoTransitionStore::new(),
        _instrument_id: String::new(),
    });
    let sounding_pool = Arc::as_ptr(&engine.sample_pool);

    assert!(!engine.commit_sample_bank());
    assert_eq!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
    assert!(
        engine.pending_sample_bank.is_some(),
        "a refused commit must leave the bank staged"
    );

    assert!(engine.release_retired_bank(1));
    assert!(engine.commit_sample_bank());
    assert_ne!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
}

#[test]
fn retiring_the_sounding_bank_refuses_while_the_retired_slot_is_occupied() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.begin_sample_bank("violin");
    engine
        .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
        .expect("sample should fit the staging bank");
    engine
        .build_zone_map(0, 0)
        .expect("empty test zone map should build");
    assert!(engine.commit_sample_bank());
    assert!(
        engine.has_retired_bank(),
        "the commit retires the placeholder"
    );
    let sounding_pool = Arc::as_ptr(&engine.sample_pool);

    assert!(!engine.retire_sample_bank());
    assert_eq!(
        Arc::as_ptr(&engine.sample_pool),
        sounding_pool,
        "a refused retire must leave the sounding bank in place"
    );

    assert!(engine.release_retired_bank(1));
    assert!(engine.retire_sample_bank());
    assert_ne!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
    assert_eq!(engine.sample_pool.len(), 0);
    assert!(engine.has_retired_bank());
}

#[test]
fn retiring_with_no_sounding_pcm_retires_nothing() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

    assert!(!engine.retire_sample_bank());
    assert!(!engine.has_retired_bank());
}

#[test]
fn an_abort_with_the_retired_slot_full_frees_the_older_bank_and_retires_the_staged_one() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.begin_sample_bank("violin");
    for _ in 0..3 {
        engine
            .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
            .expect("sample should fit the staging bank");
    }
    // `begin_sample_bank` empties the slot and a commit consumes the staged
    // bank, so only a host that skipped its release can leave one here:
    // stand one in directly, with nothing PCM-sized left to free.
    engine.retired_bank = Some(RetiredBank {
        _zone_map: ZoneMap::new(),
        open_sample: None,
        _zone_tables: None,
        sample_pool: None,
        draining: None,
        _legato_transitions: LegatoTransitionStore::new(),
        _instrument_id: String::new(),
    });

    assert!(engine.abort_sample_bank());

    assert!(engine.pending_sample_bank.is_none());
    let retired = engine
        .retired_bank
        .as_ref()
        .expect("the staged bank should now be retired");
    assert_eq!(
        retired.sample_pool.as_ref().map(|pool| pool.len()),
        Some(3),
        "the slot should hold the staged bank, not the older one"
    );
    assert!(
        !engine.release_retired_bank(1),
        "three staged entries cannot be freed in one single-entry step"
    );
    while !engine.release_retired_bank(1) {}
    assert!(!engine.has_retired_bank());
}

#[test]
fn an_abort_with_nothing_staged_retires_nothing() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

    assert!(!engine.abort_sample_bank());
    assert!(!engine.has_retired_bank());
}

#[test]
fn attaching_a_shared_bank_refuses_once_the_staged_bank_holds_pcm() {
    let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
    owner.begin_sample_bank("violin");
    owner
        .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    assert!(owner.publish_sample_bank("levain-test-attach-guard-bank"));

    let mut follower = LevainEngine::new(SAMPLE_RATE, 8);
    follower.begin_sample_bank("violin");
    follower
        .add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");

    assert!(!follower.attach_sample_bank("levain-test-attach-guard-bank"));
    assert_eq!(
        follower
            .pending_sample_bank
            .as_ref()
            .map(|pending| pending.sample_pool.len()),
        Some(1),
        "a refused attach must leave the staged PCM in place"
    );
}

#[test]
fn rejected_staged_bank_preserves_the_sounding_bank_for_retry() {
    let mut engine = engine_with_sawtooth_zone();
    engine.set_instrument("violin");
    let sounding_pool = Arc::as_ptr(&engine.sample_pool);
    assert!(engine
        .realism
        .iter()
        .all(|realism| realism.is_bowed_string_for_test()));

    engine.begin_sample_bank("trumpet");
    engine
        .add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE)
        .expect("replacement sample should fit the staging bank");
    assert!(engine.build_zone_map(MAX_ARTICULATIONS + 1, 1).is_err());
    engine.abort_sample_bank();

    assert_eq!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
    assert!(engine
        .realism
        .iter()
        .all(|realism| realism.is_bowed_string_for_test()));
    engine.note_on(60, 100);
    assert!(rms(&render(&mut engine, 24)) > 1.0e-3);
}

/// The other half of the contract, so the fix above cannot be "leave the
/// sine on forever". Once real zones exist the sampler must own the output
/// and the fallback must be out of the path.
#[test]
fn loading_real_zones_takes_the_fallback_tone_back_out_of_the_path() {
    let mut engine = engine_with_sawtooth_zone();
    engine.note_on(60, 100);
    let rendered = render(&mut engine, 24);

    assert!(
        rms(&rendered) > 1.0e-3,
        "the sampler voice must sound once a zone is loaded"
    );
    // Both candidate sources are periodic, so the zero-crossing rate names
    // which one is sounding: the loaded zone is a 200 Hz sawtooth, while
    // the fallback would sing MIDI 60 at ~261.6 Hz. Neither pitch is close
    // to the other's tolerance, so this distinguishes them outright.
    let duration_seconds = 24.0 * 128.0 / SAMPLE_RATE;
    let implied_hz = zero_crossings(&rendered) as f32 / 2.0 / duration_seconds;
    assert!(
        (180.0..=225.0).contains(&implied_hz),
        "the rendered pitch is {implied_hz:.1} Hz. The loaded sawtooth zone \
         is 200 Hz and the fallback sine at MIDI 60 is 261.6 Hz, so this \
         output is not the sampler voice the zone map should have selected."
    );
}
