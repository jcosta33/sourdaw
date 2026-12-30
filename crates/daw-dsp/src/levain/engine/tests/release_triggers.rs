use super::support::*;

// ── Audit #1833: release triggers, CC1 layer crossfade, true legato,
//    loop-seam crossfade, staggered pedal release ─────────────────────

fn articulated_wide_zone(
    id: u32,
    sample_id: u32,
    articulation: u16,
    vel: VelRange,
    is_release: bool,
) -> Zone {
    let mut zone = wide_zone(id, sample_id, vel, is_release);
    zone.articulation = articulation;
    zone
}

/// A two-articulation, one-mic engine over one sawtooth sample. The caller
/// adds its zones before the map is built for both articulations.
fn two_articulation_engine(add_zones: impl FnOnce(&mut LevainEngine, u32)) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("legato_enabled", 0.0);
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    add_zones(&mut engine, sample_id);
    engine
        .build_zone_map(2, 1)
        .expect("test zone map should build");
    engine
}

/// `(zone_id, articulation, velocity)` of each active release-trigger voice
/// at `note`: the un-held voices whose zone is a release zone.
fn release_trigger_voices(engine: &LevainEngine, note: u8) -> Vec<(u32, u16, u8)> {
    engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && !voice.held && voice.note == note)
        .filter(|voice| {
            engine
                .zone_map
                .get_zone(voice.zone_id)
                .is_some_and(|zone| zone.is_release)
        })
        .map(|voice| (voice.zone_id, voice.articulation, voice.velocity))
        .collect()
}

/// F5 — release triggers were computed (`should_trigger`/`release_vol`)
/// and immediately discarded, so a bank authored with a release-trigger
/// zone (bow lift, damper noise, key-off breath) never sounded it.
#[test]
fn note_off_fires_the_matching_release_trigger_zone() {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    let data: Vec<f32> = (0..SAMPLE_FRAMES)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let full_vel = VelRange { lo: 0, hi: 127 };
    engine.add_zone(wide_zone(0, sample_id, full_vel, false));
    engine.add_zone(wide_zone(1, sample_id, full_vel, true));
    engine.build_zone_map(1, 1).expect("zone map should build");

    engine.note_on(60, 100);
    // Hold long enough that `ReleaseTracker`'s duration scale clears its
    // 0.01 audibility floor at the engine's default CC1 (0.5).
    render(&mut engine, 400);
    let before = engine.active_voice_count();

    engine.note_off(60);

    // The sustain voice's own release tail keeps it active, so a fixed
    // voice count on its own wouldn't distinguish "released" from
    // "released and a new release-trigger voice fired". Comparing
    // against `before` does: a release trigger must add a voice, not
    // just change one already sounding.
    assert_eq!(
        engine.active_voice_count(),
        before + 1,
        "note_off on a held note with an is_release zone available must \
         allocate an additional voice for the release trigger"
    );

    let out = render(&mut engine, 200);
    let energy: f32 = out.iter().map(|s| s * s).sum();
    assert!(
        energy > 1e-4,
        "release trigger must sound audio after note_off, not be immediately silenced"
    );
}

/// #8772 — a per-note articulation that differs from the current global
/// articulation must still select its own release-trigger zone at note-off.
#[test]
fn note_off_release_trigger_uses_the_voice_articulation() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        let full = VelRange { lo: 0, hi: 127 };
        engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
        engine.add_zone(articulated_wide_zone(1, sample_id, 1, full, false));
        engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, true));
    });
    assert_eq!(engine.articulation.current, 0);

    engine.note_on_with_channel_and_articulation(60, 100, 0, 1);
    render(&mut engine, 400);
    let before = engine.active_voice_count();

    engine.note_off(60);

    assert_eq!(
        engine.active_voice_count(),
        before + 1,
        "the held voice's own articulation (1) must supply the release-trigger zone \
         while current_articulation stays 0"
    );
    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(2, 1, 100)],
        "the release voice must use articulation 1's release zone and the note's velocity"
    );
}

/// #8772 — changing current_articulation after note-on must not redirect
/// that sounding note's release trigger to the new articulation.
#[test]
fn note_off_release_trigger_uses_the_voice_articulation_after_a_switch() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        let full = VelRange { lo: 0, hi: 127 };
        engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
        engine.add_zone(articulated_wide_zone(1, sample_id, 0, full, true));
        engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, false));
        engine.add_zone(articulated_wide_zone(3, sample_id, 1, full, true));
    });
    engine.set_param("current_articulation", 1.0);
    engine.note_on(60, 100);
    render(&mut engine, 400);

    engine.set_param("current_articulation", 0.0);
    engine.note_off(60);

    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(3, 1, 100)],
        "the release trigger must keep using the articulation the sounding voice was \
         played with, not the articulation current at note-off"
    );
}

/// #8772 — overlapping same-pitch notes on two channels keep their own
/// velocity; the narrowed note-off must look up the released voice's layer.
#[test]
fn note_off_release_trigger_uses_the_voice_velocity() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        engine.add_zone(articulated_wide_zone(
            0,
            sample_id,
            0,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.add_zone(articulated_wide_zone(
            1,
            sample_id,
            1,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.add_zone(articulated_wide_zone(
            2,
            sample_id,
            1,
            VelRange { lo: 0, hi: 63 },
            true,
        ));
        engine.add_zone(articulated_wide_zone(
            3,
            sample_id,
            1,
            VelRange { lo: 64, hi: 127 },
            true,
        ));
    });
    engine.set_param("current_articulation", 1.0);
    engine.note_on_with_channel_and_articulation(60, 30, 0, 1);
    engine.note_on_with_channel_and_articulation(60, 90, 1, 1);
    render(&mut engine, 400);

    engine.note_off_on_channel(60, 1);

    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(3, 1, 90)],
        "the release lookup must use the channel-1 voice's velocity (90), not the \
         lower-velocity channel-0 voice sounding the same pitch"
    );
}

/// #8772 — the sustain pedal defers the note-off but must keep the
/// deferred voice's articulation for the release trigger at pedal-up.
#[test]
fn pedal_release_trigger_uses_the_voice_articulation() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        let full = VelRange { lo: 0, hi: 127 };
        engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
        engine.add_zone(articulated_wide_zone(1, sample_id, 1, full, false));
        engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, true));
    });
    engine.handle_cc(64, 127);
    engine.note_on_with_channel_and_articulation(60, 100, 0, 1);
    render(&mut engine, 400);
    let before = engine.active_voice_count();

    engine.note_off(60);
    assert!(
        release_trigger_voices(&engine, 60).is_empty(),
        "the held pedal must defer the release trigger"
    );
    assert_eq!(engine.active_voice_count(), before);

    engine.handle_cc(64, 0);

    assert_eq!(
        engine.active_voice_count(),
        before + 1,
        "lifting the pedal must fire the deferred note's articulation-1 release trigger \
         while current_articulation stays 0"
    );
    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(2, 1, 100)],
        "the deferred release must use the articulation and velocity stored at note-off"
    );
}

/// #8772 — a note released under the sustain pedal before its attack has
/// started still carries that held voice's velocity to the deferred release.
#[test]
fn pedal_release_trigger_uses_the_voice_velocity_for_a_pending_attack() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        engine.add_zone(articulated_wide_zone(
            0,
            sample_id,
            1,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.add_zone(articulated_wide_zone(
            1,
            sample_id,
            1,
            VelRange { lo: 0, hi: 63 },
            true,
        ));
        engine.add_zone(articulated_wide_zone(
            2,
            sample_id,
            1,
            VelRange { lo: 64, hi: 127 },
            true,
        ));
    });
    engine.set_param("current_articulation", 1.0);
    engine.handle_cc(64, 127);
    engine.note_on_with_channel_and_articulation(60, 30, 0, 1);

    let pending_attack = engine
        .voice_pool
        .voices
        .iter()
        .find(|voice| voice.active && voice.held && voice.note == 60)
        .expect("the note-on must allocate a held voice");
    assert!(
        pending_attack.attack_is_pending(),
        "the note-on's attack must still be pending before any render"
    );

    engine.set_param("current_articulation", 0.0);
    engine.note_off(60);
    render(&mut engine, 400);
    engine.handle_cc(64, 0);

    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(1, 1, 30)],
        "the pending voice's own velocity must select the low release layer, \
         not the default velocity 100"
    );
}

/// #8772 — a staggered pedal release carries the deferred voice's
/// articulation and velocity through the pending queue.
#[test]
fn staggered_pedal_release_trigger_uses_the_voice_articulation_and_velocity() {
    let mut engine = two_articulation_engine(|engine, sample_id| {
        engine.add_zone(articulated_wide_zone(
            0,
            sample_id,
            0,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.add_zone(articulated_wide_zone(
            1,
            sample_id,
            1,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.add_zone(articulated_wide_zone(
            2,
            sample_id,
            1,
            VelRange { lo: 0, hi: 63 },
            true,
        ));
        engine.add_zone(articulated_wide_zone(
            3,
            sample_id,
            1,
            VelRange { lo: 64, hi: 127 },
            true,
        ));
    });
    engine.handle_cc(64, 127);
    engine.note_on_with_channel_and_articulation(60, 30, 0, 1);
    engine.note_on_with_channel_and_articulation(62, 100, 0, 1);
    engine.note_on_with_channel_and_articulation(62, 30, 1, 1);
    render(&mut engine, 400);
    let held_62_velocities: Vec<u8> = engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.held && voice.note == 62)
        .map(|voice| voice.velocity)
        .collect();
    assert_eq!(
        held_62_velocities,
        vec![100, 30],
        "the channel-0 velocity-100 and channel-1 velocity-30 voices at 62 must both hold"
    );
    engine.note_off(60);
    engine.note_off_on_channel(62, 1);
    assert!(release_trigger_voices(&engine, 60).is_empty());
    assert!(release_trigger_voices(&engine, 62).is_empty());

    engine.handle_cc(64, 0);

    assert_eq!(
        release_trigger_voices(&engine, 60),
        vec![(2, 1, 30)],
        "the first deferred note must use its own articulation and velocity"
    );
    assert!(
        release_trigger_voices(&engine, 62).is_empty(),
        "the later deferred note is still waiting out its stagger"
    );
    render(&mut engine, 20);
    assert_eq!(
        release_trigger_voices(&engine, 62),
        vec![(2, 1, 30)],
        "the staggered note must keep its own articulation and velocity in the queue"
    );
}
