//! Tests for the owned built-in body.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;
use daw_dsp::bacteria::crossover::LinearCrossoverRevision;

use crate::scheduler::devices::effects::bacteria::BacteriaBody;
use crate::scheduler::devices::parameters::apply_builtin_param;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::timeline::DeviceParam;
// @generated-imports-end

use super::alloc_guards_common::*;

/// A hosted Bacteria processes a callback without allocating, and the
/// change it makes to the signal is provably its own doing.
///
/// The patch is chosen for coverage rather than for a sound: the
/// oversampled Smudge waveshaper on band 0, its lo-fi codec past the
/// `codecArtifact` threshold that engages the framed transform, its
/// convolver over a chosen body, and the spectral and granular
/// stages on band 1 — the stages that keep buffers of their own, and
/// so the ones an allocation could hide in. `band0_convolutionIr` is
/// in the patch rather than left out because a convolver with no
/// body chosen passes its input through
/// (`ConvolutionProcessor::process_stereo` returns early when no body
/// is chosen), so the stage would be named and never run.
///
/// Both patches select Parallel explicitly, independent of the engine
/// default. Eight 512-frame callbacks, because this patch reports 2048
/// samples of latency (band 1's spectral window is the deepest, and
/// `Parallel` pads every band and the dry tap out to the worst case), so a
/// single callback would render nothing but the alignment rings
/// filling and the assertions below would pass against silence. The
/// precondition below checks the 2048 figure directly rather than
/// leaving it asserted only in this prose.
///
/// The oracle is a second render of the identical graph, built from a
/// patch that repeats every name `BacteriaEngine::latency_samples`
/// and `realign_bands` read to size a band's delay —
/// `globalRouting`, `bandCount`, `band0_oversampling`,
/// `band0_distortionMode`, `band0_codecArtifact`,
/// `band1_spectralEnabled` and `band0_convolutionIr` — so both patches drive every band to the
/// same reported delay; the precondition below proves that equality
/// rather than assuming it. `band1_spectralEnabled` in particular has
/// to stay on in both patches, not off: it is the one enable flag
/// `spectral_latency_samples` reads directly, so turning it off in a
/// second patch (this test's earlier form) drops that band's
/// reported delay from 2048 to 0 and reddens the alignment padding
/// each render gets from `realign_bands` — the renders then differ
/// because they are aligned differently, not because a stage did or
/// did not run. The two patches differ only in `band0_drive`,
/// `band0_convolutionMix`, `band1_spectralBlur` and `band1_grainMix`
/// — controls `DistortionProcessor::process_sample`,
/// `ConvolutionProcessor::set_param`, `StftProcessor::process_frame`
/// and `GranularProcessor::set_param` read for wet output and that no
/// latency method reads at all, confirmed by grepping each arm.
/// Every other name, including every other stage's enable flag, is
/// identical between the two patches, so this comparison says nothing
/// about whether `distortionEnabled`, `lofiEnabled`,
/// `convolutionEnabled` or `granularEnabled` themselves gate any
/// processing — only allocation coverage for those stages, from the
/// guard below, is claimed.
///
/// Both renders cross the same track, clip, device-splice machinery
/// and now the same per-band delay, so anything that machinery or
/// that padding does to the signal lands identically in both and
/// cancels out of the comparison; what does not cancel is the four
/// wet controls above. Comparing the engaged render against the raw
/// input material instead — an even earlier form — does not have
/// that property: something in the graph changes samples from frame
/// 513 on for reasons of its own, so that comparison stayed green
/// with `self.engine.process_block(left, right)` deleted from
/// `BacteriaBody::process` entirely. Deleting that call makes both
/// patches here render the same pass-through output regardless of
/// which wet control they name — the parameter writes still reach
/// `self.engine`, but nothing ever reads them back — which is exactly
/// what turns this comparison red instead.
#[test]
fn a_bacteria_body_processes_a_callback_without_allocating() {
    const FRAMES: usize = 512;
    const CALLBACKS: usize = 8;
    const RENDERED: usize = FRAMES * CALLBACKS;

    let material = bacteria_guard_material(RENDERED);
    let patch_engaged = bacteria_guard_writes(&[
        ("globalRouting", 1.0),
        ("bandCount", 2.0),
        ("band0_distortionEnabled", 1.0),
        ("band0_drive", 8.0),
        ("band0_oversampling", 4.0),
        ("band0_distortionMode", BACTERIA_SMUDGE_MODE),
        ("band0_lofiEnabled", 1.0),
        ("band0_codecArtifact", 0.6),
        ("band0_convolutionEnabled", 1.0),
        ("band0_convolutionIr", 1.0),
        ("band0_convolutionMix", 0.5),
        ("band1_spectralEnabled", 1.0),
        ("band1_spectralBlur", 0.5),
        ("band1_granularEnabled", 1.0),
        ("band1_grainDensity", 40.0),
        ("band1_grainMix", 1.0),
    ]);
    // Repeats every latency-moving name from `patch_engaged` at the
    // same value — `globalRouting`, `bandCount`, `band0_oversampling`,
    // `band0_distortionMode`, `band0_codecArtifact`,
    // `band1_spectralEnabled`, `band0_convolutionIr` — and every
    // other stage's enable flag at the same value too, so the only
    // differences left are the four wet-only controls the doc above
    // names.
    let patch_muted = bacteria_guard_writes(&[
        ("globalRouting", 1.0),
        ("bandCount", 2.0),
        ("band0_distortionEnabled", 1.0),
        ("band0_drive", 0.0),
        ("band0_oversampling", 4.0),
        ("band0_distortionMode", BACTERIA_SMUDGE_MODE),
        ("band0_lofiEnabled", 1.0),
        ("band0_codecArtifact", 0.6),
        ("band0_convolutionEnabled", 1.0),
        ("band0_convolutionIr", 1.0),
        ("band0_convolutionMix", 0.0),
        ("band1_spectralEnabled", 1.0),
        ("band1_spectralBlur", 0.0),
        ("band1_granularEnabled", 1.0),
        ("band1_grainDensity", 40.0),
        ("band1_grainMix", 0.0),
    ]);

    // The comparison below is only sound if both patches present the
    // same delay; prove it here instead of assuming the patches above
    // stayed in sync with `BacteriaEngine::latency_samples` and
    // `realign_bands`. Built outside the allocation guard along with
    // the patches: these twins exist only to read back a reported
    // figure, not to stand in for the guarded renders.
    let mut engaged_twin = BacteriaBody::new(BACTERIA_GUARD_RATE);
    engaged_twin.load_patch(&patch_engaged);
    let mut muted_twin = BacteriaBody::new(BACTERIA_GUARD_RATE);
    muted_twin.load_patch(&patch_muted);
    assert_eq!(
        engaged_twin.latency_samples(),
        muted_twin.latency_samples(),
        "the two patches report different delay, so the renders below would differ by alignment padding instead of by the toggled wet controls"
    );
    assert_eq!(
        engaged_twin.latency_samples(),
        2048,
        "the eight-callback render length above assumes this patch reports 2048 samples of latency"
    );

    let rendered_engaged = render_bacteria_patch(&patch_engaged, &material);
    let rendered_muted = render_bacteria_patch(&patch_muted, &material);

    assert!(
        rendered_engaged.iter().any(|sample| *sample != 0.0),
        "the guarded callbacks rendered silence, so they covered no processing"
    );
    assert!(
        rendered_engaged
            .iter()
            .zip(&rendered_muted)
            .any(|(engaged, muted)| engaged != muted),
        "the engaged and muted renders matched, so drive, convolutionMix, spectralBlur and grainMix never reached the signal"
    );
}

/// Named writes reach the multi-effect on the audio thread without
/// allocating, including the ones that rebuild state.
///
/// These are the arms that do more than store a number:
/// `band0_oversampling` rebuilds both `OversamplingChain`s inline
/// (`crates/daw-dsp/src/primitives/oversample.rs` — every stage and
/// the interleave buffer live in the struct), `band0_distortionMode`
/// leaves and re-enters Smudge and resets its overlap-add and
/// sample-and-hold state, `band1_spectralEnabled` drains the STFT
/// buffers on the way down, `bandCount` re-derives the crossover over
/// its pre-allocated point topology and re-aims every band's alignment
/// ring, the two freezes walk the grain and bin tables, and
/// `globalRouting` moves the device between the summing law and the
/// chained one — which changes what every band is padded to. Each of
/// them also re-runs `realign_bands` and `clear_inactive_band_levels`,
/// because the engine runs both after every write.
///
/// The guard is the oracle. The two assertions only refuse a vacuous
/// pass: a render that came out silent covered no per-sample path, and
/// one carrying a non-finite sample would mean the mode churn left
/// state the sanitize pass had to scrub rather than state the engine
/// kept coherent.
///
/// The callback is 4096 frames because the writes leave the spectral
/// stage engaged, and its 2048-sample window is what every band and
/// the dry tap are then padded out to: a shorter render would be the
/// alignment rings filling, and the non-silence assertion would fail
/// on a body that behaved perfectly.
#[test]
fn a_bacteria_body_takes_named_writes_on_the_audio_thread_without_allocating() {
    const FRAMES: usize = 4096;

    let writes = bacteria_guard_writes(&[
        ("band0_oversampling", 1.0),
        ("band0_oversampling", 8.0),
        ("band0_distortionMode", BACTERIA_SMUDGE_MODE),
        ("band0_distortionMode", 0.0),
        ("band1_spectralEnabled", 1.0),
        ("band1_spectralEnabled", 0.0),
        ("band1_spectralEnabled", 1.0),
        ("bandCount", 6.0),
        ("bandCount", 1.0),
        ("bandCount", 3.0),
        ("band0_grainFreeze", 1.0),
        ("band0_spectralFreeze", 1.0),
        ("globalRouting", 0.0),
        ("globalRouting", 2.0),
    ]);
    let material = bacteria_guard_material(FRAMES);
    let mut body = BacteriaBody::new(BACTERIA_GUARD_RATE);
    let mut left = material.clone();
    let mut right = material.clone();

    assert_no_alloc(|| {
        for (name, value) in &writes {
            body.set_param(name.as_str().unwrap(), *value);
        }
        body.process(&mut left, &mut right);
    });

    assert!(
        left.iter().any(|sample| *sample != 0.0),
        "the guarded render is silent, so it covered no per-sample path"
    );
    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a write left the engine producing non-finite samples"
    );
}

/// A live replacement of the whole modulation-assignment table — a
/// clear followed by as many adds as the table holds — is what
/// [`GraphCommand::ClearModAssignments`] and
/// [`GraphCommand::AddModAssignment`] apply on the audio thread, so
/// draining a table's worth of them must not allocate any more than
/// a `SetParam` drain does. [`BacteriaBody::clear_mod_assignments`]
/// and [`BacteriaBody::add_mod_assignment`] forward verbatim to
/// [`BacteriaEngine::clear_mod_assignments`] and
/// [`BacteriaEngine::add_mod_assignment`], both of which only touch a
/// `Vec` already sized to [`MAX_MOD_ASSIGNMENTS`] — this guards that
/// claim rather than trusting the doc comment.
#[test]
fn a_bacteria_body_replaces_its_mod_assignment_table_on_the_audio_thread_without_allocating(
) {
    const FRAMES: usize = 512;
    const ROWS: usize = 64;

    let material = bacteria_guard_material(FRAMES);
    let mut body = BacteriaBody::new(BACTERIA_GUARD_RATE);
    let mut left = material.clone();
    let mut right = material.clone();

    assert_no_alloc(|| {
        body.clear_mod_assignments();
        for row in 0..ROWS {
            body.add_mod_assignment(0, 1, 0.01 * row as f32);
        }
        body.process(&mut left, &mut right);
    });

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a mod-assignment replacement left the engine producing non-finite samples"
    );
}

#[test]
fn corrected_bacteria_linear_reconfiguration_and_render_do_not_allocate() {
    let patch = bacteria_guard_writes(&[("globalRouting", 1.0), ("bandCount", 1.0)]);
    let writes = bacteria_guard_writes(&[
        ("crossoverMode", 1.0),
        ("bandCount", 2.0),
        ("bandCount", 3.0),
    ]);
    let mut effect = ActiveEffect::detached(
        9,
        PluginCore::bacteria_with_patch_and_linear_revision(
            BACTERIA_GUARD_RATE,
            &patch,
            &[],
            LinearCrossoverRevision::Corrected,
        ),
    );
    assert_eq!(effect.instance.declared_latency_frames(), Some(0));
    let mut left = [0.25_f32; 512];
    let mut right = [-0.125_f32; 512];
    let mut latencies = [0; 2];
    let mut first_output = [0.25_f32, -0.125_f32];
    let mut applied = true;
    let mut rendered_bacteria = true;
    assert_no_alloc(|| {
        applied &= apply_builtin_param(
            &mut effect.instance,
            DeviceParam::BuiltinNamed(writes[0].0),
            writes[0].1,
        );
        for (index, (name, value)) in writes[1..].iter().enumerate() {
            applied &= apply_builtin_param(
                &mut effect.instance,
                DeviceParam::BuiltinNamed(*name),
                *value,
            );
            effect.refresh_declared_latency();
            latencies[index] = effect.latency_frames;
            match &mut effect.instance {
                PluginCore::Bacteria(body) => body.process(&mut left, &mut right),
                _ => rendered_bacteria = false,
            }
            if index == 0 {
                first_output = [left[0], right[0]];
            }
        }
    });
    assert!(applied);
    assert!(rendered_bacteria);
    assert_eq!(latencies, [63, 126]);
    assert_ne!(first_output[0], 0.25);
    assert_ne!(first_output[1], -0.125);
    assert!(left.iter().chain(&right).all(|sample| sample.is_finite()));
    assert!(left.iter().chain(&right).any(|sample| *sample != 0.0));
}
