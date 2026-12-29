use crate::commands::graph::offline::*;
use crate::commands::graph::samples::*;
use crate::block_on_test;
use crate::state::{AppState, TimelineSample, TimelineSamplePool};


#[test]
fn register_timeline_sample_decodes_interleaved_stereo_and_refuses_ragged_bytes() {
    let state = AppState::default();
    let mut pcm = Vec::new();
    for frame in [[0.1f32, -0.1f32], [0.2, -0.2]] {
        pcm.extend_from_slice(&frame[0].to_le_bytes());
        pcm.extend_from_slice(&frame[1].to_le_bytes());
    }

    let ack = block_on_test(register_timeline_sample(
        "s1".to_string(),
        48_000.0,
        2,
        pcm,
        &state,
    ))
    .expect("a well-formed sample registers");
    assert_eq!(ack, serde_json::json!({ "frames": 2 }));

    let samples = state.timeline_samples.lock().expect("sample lock");
    let sample = samples.get("s1").expect("the sample is registered");
    assert_eq!(*sample.left, [0.1, 0.2]);
    assert_eq!(*sample.right, [-0.1, -0.2]);
    drop(samples);

    let refused = block_on_test(register_timeline_sample(
        "s2".to_string(),
        48_000.0,
        2,
        vec![0u8; 6],
        &state,
    ));
    assert!(refused.is_err(), "ragged bytes must refuse");
}


/// The pool refuses what a schedule could never honour: zero frames (the
/// contract forbids rendering a real source as silence) and material past
/// the per-channel registration ceiling. The ceiling is arithmetic on the
/// payload length, so proving it needs no quarter-gigabyte buffer.
#[test]
fn a_zero_frame_sample_and_one_past_the_ceiling_refuse_registration() {
    let state = AppState::default();
    let refused = block_on_test(register_timeline_sample(
        "s0".to_string(),
        48_000.0,
        2,
        Vec::new(),
        &state,
    ))
    .expect_err("zero frames must refuse");
    assert!(refused.contains("zero frames"), "got: {refused}");
    assert!(state
        .timeline_samples
        .lock()
        .expect("sample lock")
        .is_empty());

    assert!(pcm_frame_count(MAX_OFFLINE_RENDER_FRAMES * 4, 1).is_ok());
    assert!(pcm_frame_count(MAX_OFFLINE_RENDER_FRAMES * 8, 2).is_ok());
    let over = pcm_frame_count((MAX_OFFLINE_RENDER_FRAMES + 1) * 4, 1)
        .expect_err("a frame past the ceiling must refuse");
    assert!(over.to_string().contains("ceiling"), "got: {over}");
    assert!(pcm_frame_count((MAX_OFFLINE_RENDER_FRAMES + 1) * 8, 2).is_err());
}


#[test]
fn timeline_sample_pool_evicts_least_recently_registered_when_over_budget() {
    let mut pool = TimelineSamplePool::new(128);
    let make_sample = || TimelineSample {
        left: vec![0.0; 8].into(),
        right: vec![0.0; 8].into(),
        sample_rate: 48_000.0,
    }; // 16 * 4 = 64 bytes

    assert_eq!(make_sample().byte_len(), 64);

    pool.insert("s1".to_string(), make_sample());
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 64);
    assert!(pool.contains_key("s1"));

    pool.insert("s2".to_string(), make_sample());
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 128);
    assert!(pool.contains_key("s1"));
    assert!(pool.contains_key("s2"));

    pool.insert("s3".to_string(), make_sample());
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 128);
    assert!(!pool.contains_key("s1"));
    assert!(pool.contains_key("s2"));
    assert!(pool.contains_key("s3"));

    // Re-register s2 to refresh touched counter
    pool.insert("s2".to_string(), make_sample());
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 128);

    pool.insert("s4".to_string(), make_sample());
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 128);
    assert!(!pool.contains_key("s3"));
    assert!(pool.contains_key("s2"));
    assert!(pool.contains_key("s4"));

    assert!(pool.total_bytes() <= pool.max_bytes());
}


#[test]
fn register_timeline_sample_respects_pool_budget_and_evicts_oldest_pcm() {
    let state = AppState::default();
    state.timeline_samples.lock().unwrap().set_max_bytes(32);

    // 2 frames stereo = 2 * 2 * 4 = 16 bytes per sample
    let pcm_16_bytes = vec![0u8; 16];

    block_on_test(register_timeline_sample(
        "s1".to_string(),
        48_000.0,
        2,
        pcm_16_bytes.clone(),
        &state,
    ))
    .expect("s1 registers");

    block_on_test(register_timeline_sample(
        "s2".to_string(),
        48_000.0,
        2,
        pcm_16_bytes.clone(),
        &state,
    ))
    .expect("s2 registers");

    {
        let samples = state.timeline_samples.lock().unwrap();
        assert_eq!(samples.len(), 2);
        assert_eq!(samples.total_bytes(), 32);
        assert!(samples.contains_key("s1"));
        assert!(samples.contains_key("s2"));
    }

    block_on_test(register_timeline_sample(
        "s3".to_string(),
        48_000.0,
        2,
        pcm_16_bytes,
        &state,
    ))
    .expect("s3 registers");

    {
        let samples = state.timeline_samples.lock().unwrap();
        assert_eq!(samples.len(), 2);
        assert_eq!(samples.total_bytes(), 32);
        assert!(!samples.contains_key("s1"), "s1 was evicted as oldest");
        assert!(samples.contains_key("s2"));
        assert!(samples.contains_key("s3"));
        assert!(samples.total_bytes() <= samples.max_bytes());
    }
}


#[test]
fn timeline_sample_pool_re_registration_replaces_and_updates_accounting() {
    let mut pool = TimelineSamplePool::new(256);
    let sample_16 = TimelineSample {
        left: vec![0.0; 2].into(),
        right: vec![0.0; 2].into(),
        sample_rate: 48_000.0,
    }; // 4 * 4 = 16 bytes
    let sample_64 = TimelineSample {
        left: vec![0.0; 8].into(),
        right: vec![0.0; 8].into(),
        sample_rate: 48_000.0,
    }; // 16 * 4 = 64 bytes

    assert_eq!(sample_16.byte_len(), 16);
    assert_eq!(sample_64.byte_len(), 64);

    pool.insert("s1".to_string(), sample_16);
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 16);

    // Re-register s1 with 64 bytes
    pool.insert("s1".to_string(), sample_64);
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 64);

    // Re-register s1 with 16 bytes
    pool.insert(
        "s1".to_string(),
        TimelineSample {
            left: vec![0.0; 2].into(),
            right: vec![0.0; 2].into(),
            sample_rate: 48_000.0,
        },
    );
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 16);

    // Remove s1
    let removed = pool.remove("s1");
    assert!(removed.is_some());
    assert_eq!(pool.len(), 0);
    assert_eq!(
        pool.total_bytes(),
        16,
        "the returned reader still owns the PCM"
    );
    drop(removed);
    assert_eq!(pool.total_bytes(), 0);
}


#[test]
fn timeline_sample_pool_oversized_sample_retains_newest() {
    let mut pool = TimelineSamplePool::new(64);
    let sample_16 = TimelineSample {
        left: vec![0.0; 2].into(),
        right: vec![0.0; 2].into(),
        sample_rate: 48_000.0,
    }; // 16 bytes
    let sample_128 = TimelineSample {
        left: vec![0.0; 16].into(),
        right: vec![0.0; 16].into(),
        sample_rate: 48_000.0,
    }; // 128 bytes (larger than max_bytes = 64)

    // Empty pool: oversized sample is retained
    pool.insert(
        "oversized_empty".to_string(),
        TimelineSample {
            left: vec![0.0; 16].into(),
            right: vec![0.0; 16].into(),
            sample_rate: 48_000.0,
        },
    );
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 128);
    assert!(pool.contains_key("oversized_empty"));

    pool.clear();
    assert_eq!(pool.len(), 0);
    assert_eq!(pool.total_bytes(), 0);

    // Multi-entry pool: oversized sample evicts prior entries and is retained
    pool.insert("s1".to_string(), sample_16);
    pool.insert(
        "s2".to_string(),
        TimelineSample {
            left: vec![0.0; 2].into(),
            right: vec![0.0; 2].into(),
            sample_rate: 48_000.0,
        },
    );
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 32);

    pool.insert("oversized_multi".to_string(), sample_128);
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 128);
    assert!(!pool.contains_key("s1"));
    assert!(!pool.contains_key("s2"));
    assert!(pool.contains_key("oversized_multi"));
}


#[test]
fn timeline_sample_pool_lowering_max_bytes_evicts_oldest_samples() {
    let mut pool = TimelineSamplePool::new(256);
    let make_sample = || TimelineSample {
        left: vec![0.0; 8].into(),
        right: vec![0.0; 8].into(),
        sample_rate: 48_000.0,
    }; // 16 * 4 = 64 bytes

    assert_eq!(make_sample().byte_len(), 64);

    pool.insert("s1".to_string(), make_sample());
    pool.insert("s2".to_string(), make_sample());
    pool.insert("s3".to_string(), make_sample());

    assert!(pool.contains_key("s1"));
    assert!(pool.contains_key("s2"));
    assert!(pool.contains_key("s3"));
    assert_eq!(pool.len(), 3);
    assert_eq!(pool.total_bytes(), 192);

    pool.set_max_bytes(128);
    assert_eq!(pool.max_bytes(), 128);
    assert_eq!(pool.len(), 2);
    assert_eq!(pool.total_bytes(), 128);
    assert!(!pool.contains_key("s1"));
    assert!(pool.contains_key("s2"));
    assert!(pool.contains_key("s3"));

    pool.set_max_bytes(64);
    assert_eq!(pool.max_bytes(), 64);
    assert_eq!(pool.len(), 1);
    assert_eq!(pool.total_bytes(), 64);
    assert!(!pool.contains_key("s1"));
    assert!(!pool.contains_key("s2"));
    assert!(pool.contains_key("s3"));

    pool.set_max_bytes(0);
    assert_eq!(pool.max_bytes(), 0);
    assert!(pool.is_empty());
    assert_eq!(pool.len(), 0);
    assert_eq!(pool.total_bytes(), 0);
    assert!(!pool.contains_key("s3"));
}
