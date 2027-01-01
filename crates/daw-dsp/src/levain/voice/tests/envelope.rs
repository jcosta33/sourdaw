use super::super::super::types::{AdsrParams, EnvelopeScaling};
use super::super::{AdsrEnvelope, EnvelopeStage, LevainVoice, NoteOnEvent, NoteZones};
use super::support::*;

// -----------------------------------------------------------------------
// Envelope stages must complete for any finite authored time (issue #1891)
// -----------------------------------------------------------------------

/// 1e9 s of attack is far past the point where the raw `1/(attack*sr)`
/// increment falls under half an ULP of the accumulator near 1.0 — the
/// ramp used to freeze a few hundred nanoseconds above zero and the held
/// note never became audible. The floored increment must still carry the
/// stage to full level, in `1/EPSILON` samples.
#[test]
fn an_absurd_authored_attack_still_reaches_full_level() {
    let mut env = AdsrEnvelope::new(SAMPLE_RATE);
    env.configure(&AdsrParams {
        attack: 1.0e9,
        decay: 0.0,
        sustain: 1.0,
        release: 0.2,
    });
    env.trigger();

    let bound = (1.0 / f32::EPSILON) as u64 + SAMPLE_RATE as u64;
    let mut ticks = 0_u64;
    while env.current_level() < 1.0 {
        assert!(
            ticks < bound,
            "attack never reached full level: stuck at {} after {ticks} ticks",
            env.current_level()
        );
        env.tick();
        ticks += 1;
    }
    assert!(
        ticks <= bound,
        "floored attack took {ticks} ticks, past the 1/EPSILON bound"
    );
}

/// The floor must only engage where the arithmetic cannot express the
/// authored rate: a plain 1 s attack still completes in its own
/// 44,100 samples, not at the 175 s floor.
#[test]
fn attacks_under_the_f32_limit_keep_their_authored_length() {
    let mut env = AdsrEnvelope::new(SAMPLE_RATE);
    let attack = 1.0_f32;
    env.configure(&AdsrParams {
        attack,
        decay: 0.0,
        sustain: 1.0,
        release: 0.2,
    });
    env.trigger();

    let expected = (attack * SAMPLE_RATE) as u64;
    // The f32 sum drifts, so "authored length" means within a percent —
    // the stall it must not be is eight million ticks away.
    let slack = (expected as f64 * 0.01) as i64;
    let mut ticks = 0_u64;
    while env.current_level() < 1.0 {
        ticks += 1;
        env.tick();
        assert!(
            ticks as i64 <= expected as i64 + slack,
            "1 s attack exceeded its authored {expected} samples"
        );
    }
    assert!(
        (ticks as i64 - expected as i64).abs() <= slack,
        "1 s attack completed in {ticks} ticks, expected ~{expected}"
    );
}

/// `exp(-1/(release*sr))` rounds to exactly `1.0` in f32 past ~700 s, so
/// the old Release stage multiplied by 1.0 forever and the note rang
/// until something else reclaimed the voice. The capped multiplier has to
/// carry the stage down to its 1e-5 idle threshold in bounded time.
#[test]
fn an_absurd_authored_release_still_reaches_idle() {
    let mut env = AdsrEnvelope::new(SAMPLE_RATE);
    env.configure(&AdsrParams {
        attack: 0.0,
        decay: 0.0,
        sustain: 1.0,
        release: 1000.0,
    });
    env.trigger();
    while env.current_level() < 1.0 {
        env.tick();
    }
    env.release();

    // From 1.0 to the 1e-5 idle threshold at the capped rate is
    // ln(1e5)/EPSILON samples; the bound allows slack over that.
    let bound = (1.3 * (100_000.0_f32).ln() / f32::EPSILON) as u64;
    let mut ticks = 0_u64;
    while env.stage != EnvelopeStage::Idle {
        assert!(
            ticks < bound,
            "release never reached idle: stuck at {} after {ticks} ticks",
            env.current_level()
        );
        env.tick();
        ticks += 1;
    }
}

/// The Decay stage shares the Release arithmetic: past ~700 s its
/// multiplier rounded to 1.0 and the level sat above sustain forever,
/// never reaching Sustain. It must fall to the sustain in bounded time.
#[test]
fn an_absurd_authored_decay_still_reaches_sustain() {
    let mut env = AdsrEnvelope::new(SAMPLE_RATE);
    env.configure(&AdsrParams {
        attack: 0.0,
        decay: 1000.0,
        sustain: 0.5,
        release: 0.2,
    });
    env.trigger();
    while env.current_level() < 1.0 {
        env.tick();
    }

    // From 1.0 to within 0.001 of the 0.5 sustain is a 500:1 fall.
    let bound = (2.0 * (500.0_f32).ln() / f32::EPSILON) as u64;
    let mut ticks = 0_u64;
    while env.stage != EnvelopeStage::Sustain {
        assert!(
            ticks < bound,
            "decay never reached sustain: stuck at {} after {ticks} ticks",
            env.current_level()
        );
        env.tick();
        ticks += 1;
    }
}

// -----------------------------------------------------------------------
// Reconfiguring mid-Decay must keep the fall continuous, not re-seed it
// -----------------------------------------------------------------------

/// An Attack/Release macro drag re-runs `configure` on every sounding
/// voice through `set_envelope_scaling`. The macro never touches sustain,
/// so nothing about the fall's targets changes — yet the old unconditional
/// `decay_gap = 1 - sustain` reset sent a voice falling through 0.7
/// straight back toward 1.0 on the next tick, an upward jump the player
/// hears as a re-attack. The gap must be recomputed from the falling
/// level, so the next tick continues from where the voice is.
#[test]
fn a_macro_reconfiguration_mid_decay_keeps_falling_from_the_current_level() {
    let (pool, mut zone) = silent_headed_sample(0, 44_100);
    zone.amp_env = AdsrParams {
        attack: 0.0,
        decay: 2.0,
        sustain: 0.5,
        release: 0.2,
    };
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );

    // Instant attack; drive the envelope alone into mid-Decay so the
    // reading is the envelope's own state, not the rendered gain.
    voice.amp_env.tick();
    while voice.amp_env.current_level() > 0.7 {
        voice.amp_env.tick();
    }
    let pre = voice.amp_env.current_level();
    assert!(
        (0.6..=0.7).contains(&pre),
        "helper must reach mid-Decay below the peak, got level {pre}"
    );
    assert_eq!(voice.amp_env.stage, EnvelopeStage::Decay);

    voice.set_envelope_scaling(EnvelopeScaling {
        attack: 1.0,
        release: 4.0,
    });

    let after = voice.amp_env.tick();
    assert!(
        (after - pre).abs() < 1e-3,
        "a reconfiguration mid-Decay must continue the fall from {pre}, next tick read {after}"
    );
    assert!(
        after < 0.9,
        "the envelope must not snap back toward full scale, tick read {after}"
    );
}

/// Raising the sustain above the level a Decay is already at clamps the
/// recomputed gap to zero: the voice settles onto the new sustain and
/// holds there, rather than restarting its fall from full scale.
#[test]
fn raising_sustain_above_a_falling_level_clamps_the_gap_and_holds() {
    let mut env = AdsrEnvelope::new(SAMPLE_RATE);
    env.configure(&AdsrParams {
        attack: 0.0,
        decay: 2.0,
        sustain: 0.5,
        release: 0.2,
    });
    env.trigger();
    env.tick(); // instant attack lands at 1.0 and enters Decay
    while env.current_level() > 0.7 {
        env.tick();
    }
    let pre = env.current_level();
    assert!(
        (0.6..=0.7).contains(&pre),
        "helper must reach mid-Decay below the peak, got level {pre}"
    );

    env.configure(&AdsrParams {
        attack: 0.0,
        decay: 2.0,
        sustain: 0.8,
        release: 0.2,
    });

    let after = env.tick();
    assert_eq!(
        env.stage,
        EnvelopeStage::Sustain,
        "a clamped-to-zero gap must settle the stage on the next tick"
    );
    assert!(
        (after - 0.8).abs() < 1e-4,
        "the voice must settle onto the raised sustain, tick read {after}"
    );
    for _ in 0..1000 {
        let held = env.tick();
        assert!(
            (held - 0.8).abs() < 1e-4,
            "the raised sustain must hold, tick read {held}"
        );
    }
}
