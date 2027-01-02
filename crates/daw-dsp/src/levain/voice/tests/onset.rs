use super::super::super::humanize::NoteHumanization;
use super::super::super::mic::MAX_MIC_POSITIONS;
use super::super::super::types::*;
use super::super::super::zone::SamplePool;
use super::super::{LevainVoice, NoteOnEvent, NoteZones};
use super::support::*;

#[test]
fn delayed_attack_detection_distinguishes_queued_realism_and_the_last_silent_frame() {
    let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
    for stolen_tail in [false, true] {
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        if stolen_tail {
            voice.trigger(
                NoteOnEvent::new(60, 2, 127),
                &NoteZones::single(zone),
                0,
                1.0,
                &pool,
            );
            for _ in 0..500 {
                voice.tick(&pool);
            }
        }
        voice.trigger(
            NoteOnEvent::new(67, 3, 100),
            &NoteZones::single(zone),
            0,
            0.8,
            &pool,
        );
        voice.defer_realism_attack();
        assert!(voice.attack_is_pending());
        assert!(!voice.delayed_attack_is_pending());
        voice.delay_onset(2);
        assert!(voice.delayed_attack_is_pending());
        assert_eq!(voice.is_sounding(), stolen_tail);

        for _ in 0..2 {
            assert!(!voice.take_realism_attack());
            voice.tick(&pool);
            assert!(voice.delayed_attack_is_pending());
        }
        assert_eq!(voice.pending_samples, 0);
        assert_eq!(voice.amp_env.current_level(), 0.0);
        assert!(voice.take_realism_attack());
        assert!(!voice.delayed_attack_is_pending());
        voice.tick(&pool);
        assert!(voice.amp_env.current_level() > 0.0);
    }
}

#[test]
fn replacing_an_unheard_attack_keeps_its_stolen_predecessors_fade() {
    fn prepared(pool: &SamplePool, zone: Zone) -> LevainVoice {
        let mut voice = LevainVoice::new(SAMPLE_RATE);
        voice.trigger(
            NoteOnEvent::new(60, 2, 127),
            &NoteZones::single(zone),
            0,
            1.0,
            pool,
        );
        for _ in 0..500 {
            voice.tick(pool);
        }
        voice.trigger(
            NoteOnEvent::new(67, 3, 100),
            &NoteZones::single(zone),
            0,
            0.8,
            pool,
        );
        voice.delay_onset(128);
        voice.defer_realism_attack();
        for _ in 0..8 {
            voice.tick(pool);
        }
        voice
    }

    let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
    let mut reference = prepared(&pool, zone);
    let mut replaced = prepared(&pool, zone);
    replaced.trigger(
        NoteOnEvent::new(69, 4, 100),
        &NoteZones::single(zone),
        0,
        0.8,
        &pool,
    );
    replaced.delay_onset(128);
    replaced.defer_realism_attack();
    let mut peak = 0.0_f32;
    for _ in 0..64 {
        let expected = reference.tick(&pool);
        let actual = replaced.tick(&pool);
        peak = peak.max(expected[0].0.abs());
        assert_eq!(actual, expected);
    }
    assert!(
        peak > 0.001,
        "the comparison must observe the outgoing fade"
    );
    assert_eq!((replaced.note, replaced.channel), (69, 4));
    assert!(replaced.delayed_attack_is_pending());
    assert!(!replaced.take_realism_attack());
}

#[test]
fn a_delayed_stolen_attack_freezes_incoming_clocks_while_the_old_voice_fades() {
    let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 2, 127),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..500 {
        voice.tick(&pool);
    }
    voice.trigger(
        NoteOnEvent::new(67, 3, 100),
        &NoteZones::single(zone),
        0,
        0.8,
        &pool,
    );
    voice.apply_note_humanization(
        &NoteHumanization {
            timing_offset: 0.002,
            ..NoteHumanization::default()
        },
        SAMPLE_RATE,
        &pool,
    );
    let humanized = voice.pending_samples;
    voice.delay_onset(476);
    voice.defer_realism_attack();
    let total_delay = humanized + 476;
    let incoming_position = voice.playback[0].position;
    let envelope_level = voice.amp_env.current_level();
    let mut outgoing_peak = 0.0_f32;
    for frame in 0..total_delay {
        assert!(!voice.take_realism_attack());
        let sample = voice.tick(&pool)[0].0;
        if frame < (0.001 * SAMPLE_RATE) as u32 {
            outgoing_peak = outgoing_peak.max(sample.abs());
        } else {
            assert_eq!(sample, 0.0);
        }
        assert_eq!(voice.playback[0].position, incoming_position);
        assert_eq!(voice.amp_env.current_level(), envelope_level);
    }
    assert!(outgoing_peak > 0.001);
    assert!(voice.take_realism_attack());
    assert!(!voice.take_realism_attack());
    voice.tick(&pool);
    assert!(voice.playback[0].position > incoming_position);
    assert!(voice.amp_env.current_level() > envelope_level);
    assert_eq!((voice.note, voice.channel), (67, 3));
}

#[test]
fn cancelling_at_the_onset_boundary_keeps_the_outgoing_steal_fade() {
    let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 2, 127),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    for _ in 0..500 {
        voice.tick(&pool);
    }
    voice.trigger(
        NoteOnEvent::new(67, 3, 100),
        &NoteZones::single(zone),
        0,
        0.8,
        &pool,
    );
    voice.delay_onset(1);
    voice.defer_realism_attack();
    let incoming_position = voice.playback[0].position;
    voice.tick(&pool);
    assert_eq!(voice.pending_samples, 0);
    assert!(voice.attack_is_pending());
    assert_eq!(voice.amp_env.current_level(), 0.0);
    voice.release();
    assert!(voice.active && voice.steal_crossfading);
    assert!(!voice.playback[0].active);
    assert!(!voice.take_realism_attack());
    let mut outgoing_peak = 0.0_f32;
    for _ in 0..128 {
        outgoing_peak = outgoing_peak.max(voice.tick(&pool)[0].0.abs());
        assert_eq!(voice.playback[0].position, incoming_position);
    }
    assert!(outgoing_peak > 0.001);
    assert!(!voice.active);
    assert_eq!(voice.tick(&pool), [(0.0, 0.0); MAX_MIC_POSITIONS]);
}

#[test]
fn pending_realism_markers_do_not_survive_release_reset_or_retrigger() {
    let (pool, zone) = tonal_sample(SAMPLE_RATE, 1.0, 220.0, 60);
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.trigger(
        NoteOnEvent::new(60, 0, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    voice.delay_onset(88);
    voice.defer_realism_attack();
    voice.release();
    for _ in 0..128 {
        assert!(!voice.take_realism_attack());
        assert_eq!(voice.tick(&pool)[0], (0.0, 0.0));
    }
    voice.trigger(
        NoteOnEvent::new(67, 1, 100),
        &NoteZones::single(zone),
        0,
        1.0,
        &pool,
    );
    assert!(!voice.attack_is_pending());
    assert!(!voice.take_realism_attack());
    voice.defer_realism_attack();
    voice.start_crossfade(&NoteZones::single(zone), 69, 0.03, SAMPLE_RATE, &pool);
    assert!(!voice.take_realism_attack());
    voice.defer_realism_attack();
    voice.cancel_pending_attack();
    assert!(!voice.take_realism_attack());
}
