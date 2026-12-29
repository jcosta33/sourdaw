//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;

use crate::scheduler::devices::effects::bacteria::BacteriaBody;
use crate::scheduler::devices::parameters::apply_builtin_param;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::timeline::DeviceParam;
// @generated-imports-end

use super::alloc_guards_common::*;

/// The whole of what a `SetParam` drain does to a self-reporting body:
/// the write, and the latency refresh that follows it. Both run on the
/// callback, so neither may allocate.
///
/// The pair is guarded rather than the write alone because the refresh
/// is what publishes the moved figure to the graph, and a refresh that
/// reached for a dry line — building one, freeing one, or swapping a
/// fresh ring in for the new figure — would be the very
/// allocate-and-free ADR 0020 forbids. This body holds no dry line at
/// all, and the assertion below is what says so.
///
/// The moved figure is the oracle: a guard around a refresh that
/// answered nothing at all would pass on any body, so the write is one
/// the engine's reported latency really follows — 2x oversampling to
/// 8x, whose delivered delays daw-dsp pins.
#[test]
fn a_bacteria_latency_refresh_runs_under_the_allocation_guard() {
    const OPENING: usize = 7;
    const MOVED: usize = 11;

    let opening_patch = bacteria_guard_writes(&[("band0_oversampling", 2.0)]);
    let writes = bacteria_guard_writes(&[("band0_oversampling", 8.0)]);
    let mut effect = ActiveEffect::detached(
        9,
        PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &opening_patch, &[]),
    );
    assert_eq!(
        effect.instance.declared_latency_frames(),
        Some(OPENING),
        "the fixture opens at the figure the body really reports"
    );
    assert!(
        effect.aim_dry_line(OPENING, None).is_none(),
        "a registration ships this body no line, so none can leave the slot"
    );

    let mut applied = true;
    let mut moved = false;
    assert_no_alloc(|| {
        for (name, value) in &writes {
            applied &= apply_builtin_param(
                &mut effect.instance,
                DeviceParam::BuiltinNamed(*name),
                *value,
            );
        }
        moved = effect.refresh_declared_latency();
    });

    assert!(applied, "the guarded write never reached the body");
    assert!(moved, "the refresh did not report the figure moving");
    assert_eq!(
        effect.latency_frames, MOVED,
        "the effect still declares the figure it was registered with"
    );
    assert!(
        effect.dry_delay.is_none(),
        "the refresh put a dry line on a body that ships and holds none"
    );
}

/// The allocating name is dropped when it arrives on the audio
/// thread, in every spelling, and the body renders exactly as an
/// untouched twin.
///
/// Sample-exact against a twin rather than merely "close": the claim
/// is that the write never reached the engine at all, and any figure
/// short of equality would admit a write that landed and barely
/// moved the sound.
///
/// Both bodies carry a patch that makes a landed write audible — the
/// phaser engaged at full mix with the six stages its constructor
/// builds — so the refusal is what holds the two renders together.
/// That the same writes *do* change the render when they land
/// control-side is
/// `a_bacteria_patch_applies_the_allocating_names_control_side`; without
/// it this spec could pass against a name the engine ignores outright.
///
/// The name is sent bare and `band{digit}_`-prefixed, because the
/// engine reaches its stages both ways — an unmatched bare name is
/// broadcast to all six bands — so a refusal reading only the written
/// form would let the other spelling through. `band00phaserStages`
/// and `band0XphaserStages` are in the refused set for the same
/// reason `bare_bacteria_param_name`'s doc gives: the engine reads
/// the byte after the digit without checking it, so both read as
/// band 0's `phaserStages` to `apply_param` even though neither spells
/// the historical underscore, and the refusal has to catch what the
/// engine actually routes rather than only the `_`-separated spelling.
///
/// Run inside the guard as well: a refusal that returned early *after*
/// touching the engine would abort here rather than only fail the
/// comparison.
#[test]
fn a_bacteria_body_drops_the_allocating_names_on_the_audio_thread() {
    const FRAMES: usize = 512;

    let patch = bacteria_guard_writes(&[
        ("band0_phaserEnabled", 1.0),
        ("band0_phaserMix", 1.0),
        ("band0_phaserStages", 6.0),
    ]);
    let refused = bacteria_guard_writes(&[
        ("band0_phaserStages", 12.0),
        ("phaserStages", 12.0),
        ("band00phaserStages", 12.0),
        ("band0XphaserStages", 12.0),
    ]);
    let material = bacteria_guard_material(FRAMES);

    let PluginCore::Bacteria(mut written) =
        PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &patch, &[])
    else {
        unreachable!("bacteria_with_patch builds the bacteria variant");
    };
    let PluginCore::Bacteria(mut untouched) =
        PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &patch, &[])
    else {
        unreachable!("bacteria_with_patch builds the bacteria variant");
    };

    let mut written_left = material.clone();
    let mut written_right = material.clone();
    let mut untouched_left = material.clone();
    let mut untouched_right = material.clone();

    assert_no_alloc(|| {
        for (name, value) in &refused {
            written.set_param(name.as_str().unwrap(), *value);
        }
        written.process(&mut written_left, &mut written_right);
        untouched.process(&mut untouched_left, &mut untouched_right);
    });

    assert!(
        untouched_left.iter().any(|sample| *sample != 0.0),
        "the twin rendered silence, so an equality against it proves nothing"
    );
    assert_eq!(
        written_left, untouched_left,
        "an allocating name reached the engine from the audio thread and moved the \
         left channel"
    );
    assert_eq!(
        written_right, untouched_right,
        "an allocating name reached the engine from the audio thread and moved the \
         right channel"
    );
}

/// A body a musician picks while the session plays natively reaches the
/// engine on the audio thread, allocating nothing, and the device then
/// sounds exactly like one whose saved record named that body.
///
/// The picker's write is a live `SetParam`, so it arrives at
/// [`BacteriaBody::set_param`]. Refused there, the native mix would go
/// on playing the body the record opened with until the next rebuild
/// while the panel showed the new one. The twin is built control-side
/// through [`PluginCore::bacteria_with_patch`] with `metal` in its
/// record, so equality says the live write landed as the record would
/// have; the `wood` render beside it says a write that never landed
/// could not pass by accident. Both spellings the engine routes are
/// sent, as the panel addresses one band and a bare name reaches all
/// six.
#[test]
fn a_bacteria_body_takes_a_body_choice_on_the_audio_thread_without_allocating() {
    const FRAMES: usize = 512;

    let opened_with_wood = bacteria_guard_writes(&[
        ("band0_convolutionEnabled", 1.0),
        ("band0_convolutionMix", 1.0),
        ("band0_convolutionIr", 1.0),
    ]);
    let saved_with_metal = bacteria_guard_writes(&[
        ("band0_convolutionEnabled", 1.0),
        ("band0_convolutionMix", 1.0),
        ("band0_convolutionIr", 2.0),
    ]);
    let material = bacteria_guard_material(FRAMES);
    let render = |body: &mut BacteriaBody| {
        let mut left = material.clone();
        let mut right = material.clone();
        body.process(&mut left, &mut right);
        left
    };

    for spelling in ["band0_convolutionIr", "convolutionIr"] {
        let PluginCore::Bacteria(mut picked) =
            PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &opened_with_wood, &[])
        else {
            unreachable!("bacteria_with_patch builds the bacteria variant");
        };
        let PluginCore::Bacteria(mut saved) =
            PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &saved_with_metal, &[])
        else {
            unreachable!("bacteria_with_patch builds the bacteria variant");
        };
        let PluginCore::Bacteria(mut unpicked) =
            PluginCore::bacteria_with_patch(BACTERIA_GUARD_RATE, &opened_with_wood, &[])
        else {
            unreachable!("bacteria_with_patch builds the bacteria variant");
        };
        let choice = bacteria_guard_writes(&[(spelling, 2.0)]);
        let mut picked_left = material.clone();
        let mut picked_right = material.clone();

        assert_no_alloc(|| {
            for (name, value) in &choice {
                picked.set_param(name.as_str().unwrap(), *value);
            }
            picked.process(&mut picked_left, &mut picked_right);
        });

        let saved_left = render(saved.as_mut());
        assert!(
            saved_left.iter().any(|sample| *sample != 0.0),
            "the saved-metal twin rendered silence, so an equality against it proves nothing"
        );
        assert_eq!(
            picked_left, saved_left,
            "a live {spelling} write of metal did not leave the body sounding as a record \
             naming metal does"
        );
        assert_ne!(
            picked_left,
            render(unpicked.as_mut()),
            "metal and wood render alike, so the equality above cannot tell a landed \
             {spelling} write from a dropped one"
        );
    }
}
