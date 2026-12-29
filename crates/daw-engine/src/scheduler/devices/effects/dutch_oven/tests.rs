//! Tests for the owned built-in body.

// @generated-imports-begin
use proof_chamber::ProofChamberInstance;
use proof_chamber::PROOF_CHAMBER_BLOCK_FRAMES;

use crate::scheduler::devices::effects::dutch_oven::DutchOvenBody;
use crate::scheduler::devices::registry::PluginCore;
use crate::timeline::BuiltinParamName;
// @generated-imports-end

/// The rate every Dutch Oven spec here builds its body at, which is the
/// rate [`Harness::new`] builds its scheduler at. Every delay length,
/// pre-delay buffer, modulation rate and decay-rate EQ corner in the reverb
/// is derived from it, so a body built at another rate is a different room.
const DUTCH_OVEN_RATE: f32 = 48_000.0;

/// `ProofChamberInstance::set_param`'s `algorithm` wire value for the FDN-8
/// tank (`crates/proof-chamber/src/lib.rs`) — an engine whose damping curve
/// `fdn_damping_version` really moves, unlike the default plate.
const DUTCH_OVEN_FDN8: f32 = 1.0;

/// One of the reverb's own parameter names, as the mapper resolves it.
fn dutch_oven_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// Engine-spelled Dutch Oven names in the carrier
/// [`PluginCore::dutch_oven_with_patch`] takes.
fn dutch_oven_patch(entries: &[(&str, f32)]) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| (dutch_oven_name(name), *value))
        .collect()
}

/// The body [`PluginCore::dutch_oven_with_patch`] built, unwrapped so a spec
/// can render through it directly.
fn dutch_oven_body(patch: &[(&str, f32)]) -> Box<DutchOvenBody> {
    let PluginCore::DutchOven(body) =
        PluginCore::dutch_oven_with_patch(DUTCH_OVEN_RATE, &dutch_oven_patch(patch))
    else {
        unreachable!("dutch_oven_with_patch builds the dutch oven variant");
    };
    body
}

/// A decaying two-partial burst inside unity, `frames` long, built on
/// `fundamental`.
///
/// The two channels of every Dutch Oven fixture below are built on
/// different fundamentals, so a body that rendered one channel into both —
/// or that returned a channel untouched — produces a render no assertion
/// here can mistake for the right one.
fn dutch_oven_material(frames: usize, fundamental: f32) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            let t = frame as f32 / DUTCH_OVEN_RATE;
            let decay = (-2.0 * t).exp();
            let first = (2.0 * std::f32::consts::PI * fundamental * t).sin();
            let second = 0.5 * (2.0 * std::f32::consts::PI * fundamental * 5.0 * t).sin();
            decay * (first + second) / 3.0
        })
        .collect()
}

/// The left and right material every Dutch Oven spec feeds, `frames` long.
fn dutch_oven_stereo_material(frames: usize) -> (Vec<f32>, Vec<f32>) {
    (
        dutch_oven_material(frames, 220.0),
        dutch_oven_material(frames, 330.0),
    )
}

/// `left`/`right` rendered through `body` in one call.
fn dutch_oven_render(
    body: &mut DutchOvenBody,
    left: &[f32],
    right: &[f32],
) -> (Vec<f32>, Vec<f32>) {
    let mut rendered_left = left.to_vec();
    let mut rendered_right = right.to_vec();
    body.process(&mut rendered_left, &mut rendered_right);
    (rendered_left, rendered_right)
}

/// `left`/`right` rendered through a bare [`ProofChamberInstance`] in runs
/// of at most `run_frames`, the way the instance itself takes a block.
///
/// The reference side of
/// [`a_dutch_oven_body_renders_what_the_instance_renders_run_by_run`]: the
/// instance is driven directly here, so what that spec compares is the
/// body's splitting and copying against the instance's own output rather
/// than one body against another.
fn dutch_oven_instance_render(
    instance: &mut ProofChamberInstance,
    left: &[f32],
    right: &[f32],
    run_frames: usize,
) -> (Vec<f32>, Vec<f32>) {
    let frames = left.len();
    let mut out_left = Vec::with_capacity(frames);
    let mut out_right = Vec::with_capacity(frames);
    let mut rendered = 0;
    while rendered < frames {
        let run = (frames - rendered).min(run_frames);
        let run_end = rendered + run;
        let run_left = instance.process(
            &left[rendered..run_end],
            &right[rendered..run_end],
            run as u32,
        );
        let run_right = instance.get_right_ptr();
        // SAFETY: `run_left` names the instance's own `out_left`, which its
        // constructor sizes at `PROOF_CHAMBER_BLOCK_FRAMES` (1024) frames and
        // no method resizes; `run` is bounded by `run_frames`, which this
        // helper's only caller passes as exactly that length. Nothing
        // mutates the instance between the render and this read.
        out_left.extend_from_slice(unsafe { std::slice::from_raw_parts(run_left, run) });
        // SAFETY: `run_right` names the separate `out_right`, sized and
        // bounded exactly as `out_left` above.
        out_right.extend_from_slice(unsafe { std::slice::from_raw_parts(run_right, run) });
        rendered = run_end;
    }
    (out_left, out_right)
}

/// A patch that engages the reverb on both channels: fully wet, a long
/// decay and a large room, so the output is the tail rather than the input.
const DUTCH_OVEN_WET_ROOM: &[(&str, f32)] = &[("mix", 1.0), ("decay", 0.8), ("size", 0.7)];

/// The body renders exactly what the instance it wraps renders, run by run.
///
/// This is the whole claim of the body's process path. The instance clamps
/// its `frames` argument to its own 1024-frame output buffers without
/// saying so, so a host that handed it a longer callback would get one
/// run's worth of reverb and leave the rest of the block dry. 3000 frames
/// is chosen to land off that boundary: the body must split it 1024 /
/// 1024 / 952, which is exactly how the reference below is driven.
///
/// The oracle is sample identity against a bare instance carrying the same
/// patch, on both channels — the left one says the split lines up, the
/// right one says the second channel is read back at all, and the two
/// materials are built on different fundamentals so a body that copied one
/// into both would fail rather than pass.
///
/// The two assertions beside it refuse a vacuous pass: a render that came
/// out silent, or one that came back as its own input, would be
/// sample-identical to a reference that did the same nothing.
#[test]
fn a_dutch_oven_body_renders_what_the_instance_renders_run_by_run() {
    const FRAMES: usize = 3000;

    let (left, right) = dutch_oven_stereo_material(FRAMES);
    let mut body = dutch_oven_body(DUTCH_OVEN_WET_ROOM);
    let (body_left, body_right) = dutch_oven_render(&mut body, &left, &right);

    let mut instance = ProofChamberInstance::new(DUTCH_OVEN_RATE);
    for (name, value) in DUTCH_OVEN_WET_ROOM {
        instance.set_param(name, *value);
    }
    let (instance_left, instance_right) =
        dutch_oven_instance_render(&mut instance, &left, &right, PROOF_CHAMBER_BLOCK_FRAMES);

    assert_eq!(
        body_left, instance_left,
        "the body's left channel is not what the instance renders for the same patch"
    );
    assert_eq!(
        body_right, instance_right,
        "the body's right channel is not what the instance renders for the same patch"
    );
    assert!(
        body_left.iter().chain(body_right.iter()).any(|s| *s != 0.0),
        "the body rendered silence, so the identity above says nothing"
    );
    assert_ne!(
        (body_left.as_slice(), body_right.as_slice()),
        (left.as_slice(), right.as_slice()),
        "the body handed its input back unchanged, so the identity above compares two \
         pass-throughs"
    );
}

/// The reverse engine renders finite samples at 192 kHz with no `size` key.
///
/// Before the reverse engine's buffers were sized by rate, a record naming
/// algorithm 6 without a size key indexed past its capture buffer on the
/// first block above 96 kHz and aborted the desktop process; this spec
/// holds the body at the highest common device rate.
#[test]
fn a_dutch_oven_body_renders_the_reverse_engine_finite_at_192_khz() {
    const RATE: f32 = 192_000.0;
    const BLOCKS: usize = 4;

    let PluginCore::DutchOven(mut body) = PluginCore::dutch_oven_with_patch(
        RATE,
        &dutch_oven_patch(&[("algorithm", 6.0), ("mix", 1.0)]),
    ) else {
        unreachable!("dutch_oven_with_patch builds the dutch oven variant");
    };

    let (left, right) = dutch_oven_stereo_material(BLOCKS * PROOF_CHAMBER_BLOCK_FRAMES);
    let (rendered_left, rendered_right) = dutch_oven_render(&mut body, &left, &right);

    assert!(
        rendered_left
            .iter()
            .chain(rendered_right.iter())
            .all(|sample| sample.is_finite()),
        "the reverse engine produced a non-finite sample at 192 kHz"
    );
}

/// The order the four keys of an engine-switching patch are drawn in does
/// not change the device the record builds.
///
/// This is what [`DUTCH_OVEN_PATCH_PRECEDENCE`] being empty asserts, and the
/// patch is chosen to be the hardest case for it: `algorithm` resets the
/// engine it selects, `fdn_damping_version` moves the damping curve that
/// engine reads, and `decay` and `mix` are ordinary forwarded values. Drawn
/// forwards, the two ordinary values land on a live FDN-8 with the version
/// written between them; drawn backwards, they land on the plate first and
/// reach the FDN-8 only through the instance's parameter cache, after the
/// selection has applied the version.
///
/// The oracle is sample identity between the two renders on both channels.
/// The non-silence assertion refuses a vacuous pass: two silent renders are
/// identical.
#[test]
fn a_dutch_oven_patch_renders_the_same_in_either_order() {
    const FRAMES: usize = 3000;
    const AUTHORED: &[(&str, f32)] = &[
        ("algorithm", DUTCH_OVEN_FDN8),
        ("decay", 0.8),
        ("fdn_damping_version", 2.0),
        ("mix", 1.0),
    ];

    let reversed: Vec<(&str, f32)> = AUTHORED.iter().rev().copied().collect();
    let (left, right) = dutch_oven_stereo_material(FRAMES);

    let mut authored = dutch_oven_body(AUTHORED);
    let (authored_left, authored_right) = dutch_oven_render(&mut authored, &left, &right);
    let mut drawn_backwards = dutch_oven_body(&reversed);
    let (backwards_left, backwards_right) =
        dutch_oven_render(&mut drawn_backwards, &left, &right);

    assert_eq!(
        authored_left, backwards_left,
        "the record's order changed the left channel, so the patch has an ordering law this \
         body does not state"
    );
    assert_eq!(
        authored_right, backwards_right,
        "the record's order changed the right channel, so the patch has an ordering law this \
         body does not state"
    );
    assert!(
        authored_left
            .iter()
            .chain(authored_right.iter())
            .any(|s| *s != 0.0),
        "both renders are silent, so the identity above says nothing"
    );

    // And the version key really moves this fixture, so the identity above
    // is order-independence over a key that matters rather than over one
    // the render cannot hear.
    let legacy_curve: Vec<(&str, f32)> = AUTHORED
        .iter()
        .map(|(name, value)| {
            if *name == "fdn_damping_version" {
                (*name, 1.0)
            } else {
                (*name, *value)
            }
        })
        .collect();
    let mut legacy = dutch_oven_body(&legacy_curve);
    let (legacy_left, _) = dutch_oven_render(&mut legacy, &left, &right);
    assert_ne!(
        authored_left, legacy_left,
        "the damping version never reached the tank, so this patch would render the same \
         whatever order it carried that key in"
    );
}

/// The body declares the figure its own instance reports, for every engine
/// a wire value selects.
///
/// Production reports 0 throughout — the five selectable engines are
/// algorithmic and delay nothing — but that leaves the loop below unable
/// to tell a reading from a literal: a `latency_samples` that always
/// returned `0` would pass it exactly as this one does. The probe after
/// it is what a body returning a constant cannot survive. It selects the
/// convolution engine directly (`select_unexposed_engine` — nothing on the
/// wire reaches it, which is exactly why it is the one figure the crate
/// reports nonzero) on both the body's own instance and a bare instance
/// built the same way, and the oracle is equality between the two, at 128.
#[test]
fn a_dutch_oven_body_reports_the_latency_its_instance_reports() {
    let default_body = dutch_oven_body(&[]);
    let default_instance = ProofChamberInstance::new(DUTCH_OVEN_RATE);
    assert_eq!(
        default_body.latency_samples(),
        default_instance.get_latency(),
        "the body's opening figure is not the one its instance reports"
    );

    for algorithm in 1..=4 {
        let body = dutch_oven_body(&[("algorithm", algorithm as f32)]);
        let mut instance = ProofChamberInstance::new(DUTCH_OVEN_RATE);
        instance.set_param("algorithm", algorithm as f32);
        assert_eq!(
            body.latency_samples(),
            instance.get_latency(),
            "the body's figure for algorithm {algorithm} is not the one its instance reports"
        );
    }

    let mut probe = dutch_oven_body(&[]);
    probe
        .instance
        .select_unexposed_engine(proof_chamber::UnexposedEngine::Convolution);
    let mut probe_instance = ProofChamberInstance::new(DUTCH_OVEN_RATE);
    probe_instance.select_unexposed_engine(proof_chamber::UnexposedEngine::Convolution);
    assert_eq!(
        probe.latency_samples(),
        probe_instance.get_latency(),
        "the body's figure for the convolution engine is not the one its instance reports"
    );
}

/// A poisoned block leaves this body finite.
///
/// `ProofChamberInstance::process` scrubs both output buffers before it
/// hands their pointers back, and this body copies out of those buffers, so
/// the scrub is inherited rather than repeated — which is exactly why it
/// needs a spec: a body that read the engines' own state instead, or that
/// re-derived an output past the scrub, would carry the poison out. A NaN
/// reaching the device summing bus is not one bad sample: it silences the
/// mix from there on, and the reverb's own tank would recirculate it for
/// the length of the decay.
///
/// Both channels are poisoned and both are read, because the scrub runs
/// twice and one call going missing would leave one channel unscrubbed.
///
/// The finiteness assertion is the oracle. The two beside it are what stop
/// it passing vacuously, because an all-zero block is finite: the clean twin
/// says the fixture sounds at all, and the difference between the two says
/// the poison really reached this block's output rather than sitting in the
/// tank where no scrub would have been needed.
#[test]
fn a_dutch_oven_body_returns_finite_samples_from_a_poisoned_block() {
    const FRAMES: usize = 3000;

    let (material_left, material_right) = dutch_oven_stereo_material(FRAMES);
    let mut clean = dutch_oven_body(DUTCH_OVEN_WET_ROOM);
    let (clean_left, _) = dutch_oven_render(&mut clean, &material_left, &material_right);

    let mut left = material_left.clone();
    left[8] = f32::NAN;
    left[FRAMES / 2] = f32::INFINITY;
    let mut right = material_right.clone();
    right[9] = f32::NEG_INFINITY;
    right[FRAMES - 1] = f32::NAN;

    let mut poisoned = dutch_oven_body(DUTCH_OVEN_WET_ROOM);
    poisoned.process(&mut left, &mut right);

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a non-finite sample left the callback, so every route downstream of this strip is \
         poisoned from here on"
    );
    assert!(
        clean_left.iter().any(|sample| *sample != 0.0),
        "the clean twin rendered silence, so the finiteness above says nothing"
    );
    assert_ne!(
        left, clean_left,
        "the poisoned block rendered exactly as the clean one did, so the non-finite input \
         never reached the output and the scrub had nothing to catch"
    );
}

/// The body renders and switches engines without allocating.
///
/// The guard is the oracle, and it covers the two paths the callback takes:
/// the render, and the writes. `algorithm` is the write that used to
/// construct the engine it selected (#3307) and now selects one of the five
/// the constructor already built; `freeze` and `shimmer` engage stages that
/// keep state of their own; and every forwarded name is also recorded into
/// the instance's parameter cache, whose backing store is taken at
/// construction and which evicts rather than growing.
///
/// The value parameters — `mix`, `decay`, `size`, `damping`, `shimmer`,
/// `freeze` and `fdn_damping_version` — are written and rendered once to
/// warm *outside* the guard, the same discipline the reverb's own guards
/// use before opening theirs (`guarded_run_after`,
/// `crates/proof-chamber/tests/reverb_process_rt.rs`, eight blocks before
/// the guarded loop): the constructor legitimately allocates every engine
/// (ADR 0020), and building the writes' `Vec` allocates too, so both stay
/// outside. This populates the parameter cache before the guard opens,
/// which is what makes the switches inside it exercise
/// `replay_cached_parameters` over a real cache rather than an empty one.
///
/// Inside the guard, the body renders once on its warmed engine, then
/// walks `algorithm` through every value a wire can legally select —
/// 0, 1, 2, 3, 6 — rendering a block after each switch, so every one of
/// the five selectable engines' `process` runs under the guard and each
/// switch's `replay_cached_parameters` runs over the populated cache.
/// `algorithm` 4 and 5 are excluded because `ProofChamberInstance::set_param`
/// folds them to Plate — they are reserved for the two unexposed engines,
/// see [`DutchOvenBody`]'s struct doc — and the walk ends on 6 so the
/// render the two assertions below inspect is the reverse engine's.
///
/// `mix` is written at 0.5 rather than fully wet for that same last
/// render's sake: `ReverseReverb::reset` clears both of its capture
/// buffers, so the read side plays back silence for its whole
/// `reverse_len` (over a second at this rate) after every switch onto it,
/// far longer than the one block rendered here. A fully wet mix would
/// make that render's non-silence assertion depend on a buffer this test
/// never fills; the dry half that 0.5 leaves in the mix is what the
/// assertion actually observes.
///
/// The two assertions beside the guard refuse a vacuous pass: a render that
/// came out silent covered no per-sample path, and one carrying a
/// non-finite sample would mean a write left the reverb producing state the
/// scrub had to catch rather than state it kept coherent.
#[test]
fn a_dutch_oven_body_does_not_allocate_while_rendering_and_switching_engines() {
    const FRAMES: usize = 2048;

    let value_writes = dutch_oven_patch(&[
        ("mix", 0.5),
        ("decay", 0.8),
        ("size", 0.7),
        ("damping", 0.3),
        ("shimmer", 1.0),
        ("freeze", 1.0),
        ("fdn_damping_version", 2.0),
    ]);
    let (material_left, material_right) = dutch_oven_stereo_material(FRAMES);
    let mut body = DutchOvenBody::new(DUTCH_OVEN_RATE);
    for (name, value) in &value_writes {
        body.set_param(name.as_str().unwrap(), *value);
    }
    let mut left = material_left.clone();
    let mut right = material_right.clone();
    body.process(&mut left, &mut right);

    left.copy_from_slice(&material_left);
    right.copy_from_slice(&material_right);
    assert_no_alloc::assert_no_alloc(|| {
        body.process(&mut left, &mut right);
        for algorithm in [0.0, 1.0, 2.0, 3.0, 6.0] {
            body.set_param("algorithm", algorithm);
            body.process(&mut left, &mut right);
        }
    });

    assert!(
        left.iter().chain(right.iter()).any(|sample| *sample != 0.0),
        "the guarded render is silent, so it covered no per-sample path"
    );
    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a write left the reverb producing non-finite samples"
    );
}
