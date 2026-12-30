use super::super::*;
use super::note_on;
use crate::plugin_slot::{MidiNoteEvent, TransportState};

#[test]
fn actual_evaluator_keeps_the_published_near_boundary_vector() {
    let mut events = MidiEventBuffer::new();
    assert!(events.try_push(MidiNoteEvent {
        probability_cutoff: probability_percent_to_cutoff(88.92774630813615),
        project_probability_seed: u32::MAX,
        clip_id_hash: hash_probability_id("loop-🎹"),
        event_id_hash: hash_probability_id("note-Ω"),
        absolute_occurrence_index: 4_294_967_297,
        ..note_on(60)
        voice_id: None,
    }));

    ProbabilityEvaluator.process_midi(&mut events, &TransportState::default(), 48_000.0, 128);

    assert_eq!(events.len(), 1);
}

#[test]
fn does_not_shift_when_an_unrelated_event_is_inserted() {
    let target = MidiNoteEvent {
        probability_cutoff: probability_percent_to_cutoff(20.0),
        project_probability_seed: 0xdecafbad,
        clip_id_hash: hash_probability_id("clip-target"),
        event_id_hash: hash_probability_id("event-target"),
        absolute_occurrence_index: 7,
        ..note_on(60)
        voice_id: None,
    };

    let mut isolated = MidiEventBuffer::new();
    assert!(isolated.try_push(target));
    ProbabilityEvaluator.process_midi(&mut isolated, &TransportState::default(), 48_000.0, 128);

    let mut with_unrelated = MidiEventBuffer::new();
    assert!(with_unrelated.try_push(MidiNoteEvent {
        probability_cutoff: probability_percent_to_cutoff(50.0),
        project_probability_seed: 0x12345678,
        clip_id_hash: hash_probability_id("clip-unrelated"),
        event_id_hash: hash_probability_id("event-unrelated"),
        absolute_occurrence_index: 99,
        ..note_on(61)
        voice_id: None,
    }));
    assert!(with_unrelated.try_push(target));
    ProbabilityEvaluator.process_midi(
        &mut with_unrelated,
        &TransportState::default(),
        48_000.0,
        128,
    );

    let isolated_kept_target = isolated.iter().any(|event| event.note == target.note);
    let inserted_kept_target = with_unrelated.iter().any(|event| event.note == target.note);
    assert_eq!(inserted_kept_target, isolated_kept_target);
}

#[test]
fn matches_the_cross_runtime_tuple_corpus() {
    let corpus = [
        (0, "clip-0", "event-0", 0, 2_209_426_670, 50.0, false),
        (1, "clip-a", "event-alpha", 0, 1_901_562_438, 50.0, true),
        (
            0xdecafbad,
            "clip-1",
            "event-alpha",
            0,
            283_418_835,
            50.0,
            true,
        ),
        (
            0xdecafbad,
            "clip-1",
            "event-beta",
            0,
            3_377_534_636,
            50.0,
            false,
        ),
        (
            u32::MAX,
            "loop-🎹",
            "note-Ω",
            4_294_967_297,
            3_819_417_621,
            90.0,
            true,
        ),
        (
            0x12345678,
            "clip-shared",
            "event-stable",
            42,
            3_065_371_926,
            70.0,
            false,
        ),
    ];

    for (seed, clip_id, event_id, occurrence, expected_roll, probability, expected_decision) in
        corpus
    {
        let roll = deterministic_probability_roll(
            seed,
            hash_probability_id(clip_id),
            hash_probability_id(event_id),
            occurrence,
        );
        assert_eq!(roll, expected_roll);
        assert_eq!(
            u64::from(roll) < probability_percent_to_cutoff(probability),
            expected_decision
        );
    }
}

#[test]
fn converts_percentages_to_the_shared_fixed_cutoff() {
    let corpus = [
        (0.0, 0),
        (50.0, 2_147_483_648),
        (88.92774630813615, 3_819_417_622),
        (100.0, PROBABILITY_CUTOFF_RANGE),
    ];

    for (probability_percent, expected_cutoff) in corpus {
        assert_eq!(
            probability_percent_to_cutoff(probability_percent),
            expected_cutoff
        );
    }
}

#[test]
fn has_exact_edges_and_binomial_balance() {
    let clip_id_hash = hash_probability_id("distribution-clip");
    let event_id_hash = hash_probability_id("distribution-event");
    let sample_count = 10_000_u64;
    let mut accepted_at_half = 0_i64;
    let half_cutoff = probability_percent_to_cutoff(50.0);

    for occurrence in 0..sample_count {
        let roll =
            deterministic_probability_roll(0x5eed1234, clip_id_hash, event_id_hash, occurrence);
        if u64::from(roll) < half_cutoff {
            accepted_at_half += 1;
        }
    }

    let expected = sample_count as i64 / 2;
    let three_sigma = 150_i64;
    assert_eq!(accepted_at_half, 5_009);
    assert!((accepted_at_half - expected).abs() <= three_sigma);

    let target = MidiNoteEvent {
        probability_cutoff: probability_percent_to_cutoff(25.0),
        project_probability_seed: 0x5eed1234,
        clip_id_hash,
        event_id_hash,
        absolute_occurrence_index: 17,
        ..note_on(62)
        voice_id: None,
    };
    let mut isolated = MidiEventBuffer::new();
    assert!(isolated.try_push(target));
    ProbabilityEvaluator.process_midi(&mut isolated, &TransportState::default(), 48_000.0, 128);

    let mut interleaved = MidiEventBuffer::new();
    assert!(interleaved.try_push(MidiNoteEvent {
        probability_cutoff: 0,
        ..note_on(60)
        voice_id: None,
    }));
    assert!(interleaved.try_push(target));
    assert!(interleaved.try_push(MidiNoteEvent {
        probability_cutoff: PROBABILITY_CUTOFF_RANGE,
        ..note_on(61)
        voice_id: None,
    }));
    ProbabilityEvaluator.process_midi(&mut interleaved, &TransportState::default(), 48_000.0, 128);

    assert!(!interleaved.iter().any(|event| event.note == 60));
    assert!(interleaved.iter().any(|event| event.note == 61));
    assert_eq!(
        isolated.iter().any(|event| event.note == target.note),
        interleaved.iter().any(|event| event.note == target.note),
    );
}
