use super::super::super::types::*;
use super::super::super::zone::SamplePool;
use super::super::{LevainVoice, NoteOnEvent, NoteZones, VoicePool};
use super::support::*;

/// A release tail still at full envelope must be more protected than a spent one.
#[test]
fn a_release_tail_still_at_full_envelope_outranks_a_spent_one() {
    let mut still_open = releasing_at(0.2);
    still_open.energy = 0.0;
    still_open.age = 500;

    let mut spent = releasing_at(5e-4);
    spent.energy = 0.0;
    spent.age = 500;

    assert!(
        spent.is_better_steal_victim(&still_open),
        "a spent tail at envelope level {} must be chosen as steal victim over one still open at level {}",
        spent.amp_env.current_level(),
        still_open.amp_env.current_level()
    );
}

/// The shape an energy-only reading gets wrong: a zone whose recorded head is
/// silent, struck and let go inside that head. The voice has emitted nothing,
/// so energy is 0.0 — but the envelope is still open and the recording's body
/// is still ahead of the playhead.
#[test]
fn a_zero_energy_release_tail_can_still_have_an_audible_body_to_render() {
    const HEAD_FRAMES: u32 = 22_050; // 0.5 s of recorded silence
    const BODY_FRAMES: u32 = 44_100; // 1.0 s of full-scale body
    const HELD_FRAMES: usize = 4_410; // 0.1 s: struck and let go
    const RELEASED_FRAMES: usize = 8_820; // 0.2 s more, still inside the head

    let (pool, zone) = silent_headed_sample(HEAD_FRAMES, BODY_FRAMES);
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    let mut heard_while_held = 0.0_f32;
    for _ in 0..HELD_FRAMES {
        heard_while_held = heard_while_held.max(voice.tick(&pool)[0].0.abs());
    }
    voice.release();
    for _ in 0..RELEASED_FRAMES {
        heard_while_held = heard_while_held.max(voice.tick(&pool)[0].0.abs());
    }

    assert_eq!(
        heard_while_held, 0.0,
        "the note must be let go before the recording says anything, or this is not the shape under test"
    );
    assert!(voice.amp_env.is_releasing(), "the voice must be releasing");

    let mut spent = releasing_at(5e-4);
    spent.energy = 0.0;
    spent.age = voice.age;

    assert!(
        spent.is_better_steal_victim(&voice),
        "a voice with unheard body left to render must be protected over a spent tail"
    );

    // What stealing this slot would have thrown away.
    let mut discarded_peak = 0.0_f32;
    for _ in 0..(HEAD_FRAMES + BODY_FRAMES) as usize {
        discarded_peak = discarded_peak.max(voice.tick(&pool)[0].0.abs());
    }

    assert!(
        discarded_peak > 0.05,
        "the tail must still render something plainly audible for this test to mean anything: peak {discarded_peak}"
    );
}

/// A free voice is the top of the stealing order.
#[test]
fn a_free_voice_is_the_top_of_the_stealing_order() {
    let free = LevainVoice::new(SAMPLE_RATE);
    assert!(!free.active);

    let mut spent = releasing_at(5e-4);
    spent.energy = 0.0;
    spent.age = 10_000;

    assert!(
        free.is_better_steal_victim(&spent),
        "a free voice must be chosen before any active voice"
    );
}

/// Releasing tail is preferred for stealing over a sounding held voice.
#[test]
fn steal_priority_prefers_inaudible_release_tail_over_sounding_voice() {
    let mut sounding = LevainVoice::new(SAMPLE_RATE);
    sounding.active = true;
    sounding.energy = 0.05;
    sounding.age = 10_000;
    sounding.velocity = 100;
    sounding.amp_env.configure(&AdsrParams {
        attack: 0.0,
        decay: 0.0,
        sustain: 1.0,
        release: 0.05,
    });
    sounding.amp_env.trigger();
    sounding.amp_env.tick();

    let mut inaudible_releasing = releasing_at(5e-4);
    inaudible_releasing.energy = 0.0;
    inaudible_releasing.age = 0;

    assert!(
        inaudible_releasing.is_better_steal_victim(&sounding),
        "releasing tail must be preferred for stealing over a sounding voice"
    );

    let mut pool = VoicePool {
        voices: vec![sounding, inaudible_releasing],
    };
    assert_eq!(
        pool.allocate(),
        1,
        "`allocate` must take the releasing tail at index 1, not the sounding voice at index 0"
    );
}

#[test]
fn newly_struck_note_is_not_stolen_over_quiet_sustaining_note() {
    let (pool, zone) = silent_headed_sample(0, 44100);

    // Voice 0: quiet sustaining note (velocity 20, sustain 1.0, rendered for 5000 samples)
    let mut quiet_sustaining = LevainVoice::new(SAMPLE_RATE);
    quiet_sustaining.trigger(
        NoteOnEvent::new(60, 0, 20),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..5000 {
        quiet_sustaining.tick(&pool);
    }

    // Voice 1: loud newly-struck note (velocity 100, sustain 1.0, rendered for only 5 samples)
    // In the old energy-based score, its energy was 0.0 so it was chosen as victim.
    let mut loud_newly_struck = LevainVoice::new(SAMPLE_RATE);
    loud_newly_struck.trigger(
        NoteOnEvent::new(64, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..5 {
        loud_newly_struck.tick(&pool);
    }

    assert!(
        quiet_sustaining.is_better_steal_victim(&loud_newly_struck),
        "quiet sustaining note (audible level {}) must be chosen as steal victim over loud newly struck note (audible level {})",
        quiet_sustaining.audible_level(),
        loud_newly_struck.audible_level()
    );

    let mut voice_pool = VoicePool {
        voices: vec![loud_newly_struck, quiet_sustaining],
    };
    // allocate should choose index 1 (quiet sustaining), not index 0 (loud newly struck)
    assert_eq!(voice_pool.allocate(), 1);
}

#[test]
fn releasing_note_is_stolen_before_held_sustaining_note() {
    let (pool, zone) = silent_headed_sample(0, 44100);

    // Voice 0: loud held sustaining note (velocity 100, sustain 1.0)
    let mut held_voice = LevainVoice::new(SAMPLE_RATE);
    held_voice.trigger(
        NoteOnEvent::new(60, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..1000 {
        held_voice.tick(&pool);
    }

    // Voice 1: loud releasing note (velocity 100, but released)
    let mut releasing_voice = LevainVoice::new(SAMPLE_RATE);
    releasing_voice.trigger(
        NoteOnEvent::new(64, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..1000 {
        releasing_voice.tick(&pool);
    }
    releasing_voice.release();
    for _ in 0..100 {
        releasing_voice.tick(&pool);
    }

    assert!(releasing_voice.amp_env.is_releasing());
    assert!(!held_voice.amp_env.is_releasing());
    assert!(
        releasing_voice.is_better_steal_victim(&held_voice),
        "releasing note must be stolen before active held note"
    );

    let mut voice_pool = VoicePool {
        voices: vec![held_voice, releasing_voice],
    };
    assert_eq!(voice_pool.allocate(), 1);
}

#[test]
fn oldest_note_discrimination_works_past_10000_samples() {
    let (pool, zone) = silent_headed_sample(0, 88200);

    // Both voices have identical velocity and envelope level (both sustaining at full level)
    // Voice 0 is older: age 30,000 samples (> 208 ms / 10,000 samples)
    let mut older_voice = LevainVoice::new(SAMPLE_RATE);
    older_voice.trigger(
        NoteOnEvent::new(60, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..30000 {
        older_voice.tick(&pool);
    }

    // Voice 1 is younger: age 15,000 samples (also > 10,000 samples)
    let mut younger_voice = LevainVoice::new(SAMPLE_RATE);
    younger_voice.trigger(
        NoteOnEvent::new(64, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..15000 {
        younger_voice.tick(&pool);
    }

    assert!(older_voice.age > 10000);
    assert!(younger_voice.age > 10000);
    assert_eq!(older_voice.audible_level(), younger_voice.audible_level());

    assert!(
        older_voice.is_better_steal_victim(&younger_voice),
        "older voice (age {}) must be chosen as victim over younger voice (age {}) past 10,000 samples",
        older_voice.age,
        younger_voice.age
    );

    let mut voice_pool = VoicePool {
        voices: vec![younger_voice, older_voice],
    };
    assert_eq!(voice_pool.allocate(), 1);
}

#[test]
fn steal_transition_renders_smoothly_without_click_discontinuity() {
    // Create a constant tone
    let frames = 44100;
    let data: Vec<f32> = vec![0.8; frames as usize];
    let mut pool = SamplePool::new();
    let sample_id = pool.add(data, frames, 1, SAMPLE_RATE).unwrap();

    let zone = Zone {
        id: 0,
        key: KeyRange { lo: 0, hi: 127 },
        vel: VelRange { lo: 0, hi: 127 },
        articulation: 0,
        rr_pos: 0,
        rr_len: 1,
        mic: 0,
        is_release: false,
        sample: SampleRef {
            sample_id,
            root_key: 60,
            tune_cents: 0,
            start: 0,
            end: frames,
            loop_mode: LoopMode::Forward,
            loop_start: 0,
            loop_end: frames,
            loop_crossfade: 0,
        },
        amp_env: AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.1,
        },
        gain_db: 0.0,
    };

    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 0, 127),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    // Render until voice is stably outputting ~0.8
    let mut last_sample = 0.0;
    for _ in 0..500 {
        last_sample = voice.tick(&pool)[0].0;
    }
    assert!(
        (last_sample - 0.8).abs() < 0.05,
        "voice should be sounding near full scale: {last_sample}"
    );

    // Now steal the sounding voice with another note (e.g. note 67)
    voice.trigger(
        NoteOnEvent::new(67, 0, 127),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    // Verify the very first sample rendered after the steal does NOT jump to 0.0 (no single-sample click)
    let first_sample_after_steal = voice.tick(&pool)[0].0;
    let initial_step = (first_sample_after_steal - last_sample).abs();
    assert!(
        initial_step < 0.05,
        "transition must be smooth at sample 0: last sample before steal was {last_sample}, first sample after was {first_sample_after_steal}, step was {initial_step}"
    );

    // Verify all samples during the 1 ms transition window have smooth sample-to-sample deltas
    let fade_samples = (0.001 * SAMPLE_RATE).round() as usize; // ~44 samples
    let mut prev = first_sample_after_steal;
    for _ in 1..fade_samples {
        let curr = voice.tick(&pool)[0].0;
        let delta = (curr - prev).abs();
        assert!(
            delta < 0.05,
            "transition samples must change smoothly: step was {delta} between {prev} and {curr}"
        );
        prev = curr;
    }
}
