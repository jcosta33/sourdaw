//! Native offline return-tail coverage and Nightly render invariance.
//!
//! The short send-fed delay decay case runs in ordinary PR CI. The broader
//! invariance cases are `#[ignore]`d and named `render_invariance_*`, so the
//! nightly job selects them with
//! `cargo test --package sourdaw-native --features napi-addon render_invariance -- --ignored`.
//!
//! The graph is built through the same JSON command surface the app sends and
//! mapped by the same mapper, so stock devices are the bodies the app places.
//! Source material is generated in the test from fixed formulas and a
//! fixed-seed generator: nothing is random per run, and nothing is resampled
//! (each sample is generated at the rate it renders at).
//!
//! What the surface cannot express, and so is absent from the fixture:
//! - a built-in sidechain: `connect-clap-detector` / `connect-vst3-detector`
//!   key a hosted plugin only, and the offline mapping refuses a VST3 route;
//! - a tempo map: the surface addresses time in seconds, so "musical time" is
//!   seconds here.

use super::*;

/// Reference block size: the one `OfflineRenderer::render` uses.
const REFERENCE_BLOCK: usize = 512;

/// Largest block the live engine can hand `process_block`
/// (`MAX_CALLBACK_FRAMES`), which `render_in_blocks` refuses to exceed.
const LARGEST_BLOCK: usize = daw_engine::audio_thread::MAX_CALLBACK_FRAMES;

/// Powers of two up to the live ceiling, plus odd sizes not aligned to the
/// 512-frame reference, which is what detecting a block-grain dependence
/// relies on.
const BLOCK_SIZES: [usize; 9] = [32, 64, 128, 1024, 2048, LARGEST_BLOCK, 37, 441, 1000];

struct Noise(u32);

impl Noise {
    /// xorshift32 with a fixed seed: deterministic white noise in [-1, 1).
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        (self.0 as f32 / u32::MAX as f32) * 2.0 - 1.0
    }
}

fn sine(rate: f32, hz: f64, amplitude: f32, frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            amplitude * (std::f64::consts::TAU * hz * frame as f64 / f64::from(rate)).sin() as f32
        })
        .collect()
}

/// A sine with a noise burst on its second half-second and a few impulses, so
/// every stage has tonal, broadband and transient material to disagree about.
fn lead_material(rate: f32, frames: usize) -> Vec<f32> {
    let mut noise = Noise(0x9e37_79b9);
    let mut material = sine(rate, 220.37, 0.35, frames);
    let burst = (rate as usize / 2)..(rate as usize);
    for frame in burst.filter(|frame| *frame < frames) {
        material[frame] += 0.2 * noise.next();
    }
    for frame in [1_234, 20_011, 47_777, 91_003] {
        if frame < frames {
            material[frame] += 0.5;
        }
    }
    material
}

fn pad_material(rate: f32, frames: usize) -> Vec<f32> {
    let mut noise = Noise(0x1234_5678);
    sine(rate, 98.1, 0.25, frames)
        .into_iter()
        .map(|sample| sample + 0.08 * noise.next())
        .collect()
}

fn pool_of(rate: f32, sources: &[(&str, Vec<f32>)]) -> TimelineSamplePool {
    let mut samples = TimelineSamplePool::default();
    for (id, material) in sources {
        samples.insert(
            (*id).to_string(),
            TimelineSample {
                left: material.clone().into(),
                right: material
                    .iter()
                    .map(|sample| sample * 0.9)
                    .collect::<Vec<_>>()
                    .into(),
                sample_rate: rate,
            },
        );
    }
    samples
}

fn strip(kind: &str, id: &str, gain: f64, devices: Value) -> Value {
    let id_key = if kind == "create-bus-strip" {
        "busId"
    } else {
        "trackId"
    };
    json!({ "kind": kind, id_key: id, "name": id, "state": strip_state(gain),
            "devices": devices, "honorMuted": true, "contributesAudio": true })
}

fn device(id: &str, device_type: &str, parameter_values: Value) -> Value {
    json!({ "id": id, "type": device_type, "bypassed": false, "parameterValues": parameter_values })
}

fn clip(track: &str, source: &str, start: f64, duration: f64) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track, "source": { "sourceId": source },
        "startTime": start, "sourceOffsetSeconds": 0, "durationSeconds": duration,
        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
}

fn ramp(target: Value, value: f64, start: f64, land: f64) -> Value {
    json!({ "kind": "write-parameter", "target": target,
            "write": { "shape": "ramp-to", "value": value, "startTime": start, "landTime": land } })
}

/// The realistic graph: a modulated, delayed lead with a send to a delay bus,
/// a latent mastering chain on a panned pad beside a dry sibling, and stamped
/// writes at frames not aligned to the 512-frame reference block.
fn rich_graph() -> Value {
    json!([
        strip(
            "create-track-strip",
            "lead",
            1.0,
            json!([
                device(
                    "d-trem",
                    "builtin-tremolo",
                    json!({ "rate_hz": 5.37, "depth": 0.6 })
                ),
                device(
                    "d-delay",
                    "builtin-delay",
                    json!({
                "time_ms": 173.3, "feedback": 0.72, "mix": 0.4,
                "lowcut_hz": 120.0, "highcut_hz": 9_000.0 })
                ),
            ])
        ),
        strip(
            "create-track-strip",
            "pad",
            0.8,
            json!([
                device(
                    "d-pan",
                    "builtin-autopan",
                    json!({ "rate_hz": 0.77, "depth": 0.8, "shape": 1 })
                ),
                device("d-proof", "proof", json!({ "lim_lookahead": 7.3 })),
            ])
        ),
        strip("create-track-strip", "dry", 0.5, json!([])),
        strip(
            "create-bus-strip",
            "echo",
            1.0,
            json!([device(
                "d-echo",
                "builtin-delay",
                json!({
                "time_ms": 61.7, "feedback": 0.55, "mix": 1.0 })
            ),])
        ),
        json!({ "kind": "add-send", "trackId": "lead", "busId": "echo", "tap": "post-fader", "level": 0.45 }),
        json!({ "kind": "add-send", "trackId": "pad", "busId": "echo", "tap": "pre-fader", "level": 0.3 }),
        clip("lead", "lead", 0.0, 2.5),
        clip("pad", "pad", 0.1337, 2.4),
        clip("dry", "lead", 0.5, 2.0),
    ])
}

/// One family of stamped writes, at times that are not block aligned.
///
/// Stamped built-in device-parameter writes (`write-device-parameter`) are
/// absent on purpose: the scheduler lands them at the head of the block that
/// reaches them (`AudioScheduler::apply_due_device_params`), so today they
/// move with the block size. They return here as a family once they land on
/// their own frame.
#[derive(Clone, Copy, Debug)]
enum Stamps {
    Fader,
    Pan,
    SendLevel,
}

const ALL_STAMPS: [Stamps; 3] = [Stamps::Fader, Stamps::Pan, Stamps::SendLevel];

fn stamp_commands(family: Stamps) -> Vec<Value> {
    match family {
        Stamps::Fader => vec![ramp(
            json!({ "kind": "track-fader", "trackId": "lead" }),
            0.4,
            0.3137,
            1.0123,
        )],
        Stamps::Pan => vec![ramp(
            json!({ "kind": "track-pan", "trackId": "pad" }),
            0.5,
            0.5,
            1.7,
        )],
        Stamps::SendLevel => vec![ramp(
            json!({ "kind": "track-send-level", "trackId": "lead", "busId": "echo" }),
            0.1,
            1.1,
            1.9,
        )],
    }
}

/// The structure plus the chosen stamp families.
fn rich_graph_with(families: &[Stamps]) -> Value {
    let mut commands = rich_graph().as_array().cloned().expect("an array");
    commands.extend(families.iter().flat_map(|family| stamp_commands(*family)));
    Value::Array(commands)
}

fn rich_pool(rate: f32) -> TimelineSamplePool {
    let frames = (rate * 3.0) as usize;
    pool_of(
        rate,
        &[
            ("lead", lead_material(rate, frames)),
            ("pad", pad_material(rate, frames)),
        ],
    )
}

/// Map `commands` and render `frames` frames in `block` steps from a fresh
/// renderer, exactly as `render_offline_ops` builds one (the transport rolls
/// from frame zero), so this exercises the renderer the app prints with.
fn render(
    commands: &Value,
    samples: &TimelineSamplePool,
    rate: f32,
    frames: usize,
    block: usize,
) -> (Vec<f32>, Vec<f32>) {
    let mut renderer = renderer_for(commands, samples, rate);
    renderer
        .render_in_blocks(frames, block)
        .expect("a legal block size")
}

fn renderer_for(commands: &Value, samples: &TimelineSamplePool, rate: f32) -> OfflineRenderer {
    let mapped = map_unbound_batch(
        &batch(commands.clone()),
        &mut GraphRegistry::default(),
        samples,
        rate,
    )
    .expect("the fixture maps");
    let mut renderer = OfflineRenderer::new(rate, mapped.ops.len() + 1);
    renderer
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .expect("the transport fits");
    for op in mapped.ops {
        renderer.push(op).expect("the batch fits");
    }
    renderer
}

/// The first channel-frame at which two renders differ, with both values.
fn first_difference(reference: &[f32], other: &[f32]) -> Option<(usize, f32, f32)> {
    reference
        .iter()
        .zip(other)
        .position(|(a, b)| a.to_bits() != b.to_bits())
        .map(|frame| (frame, reference[frame], other[frame]))
}

fn max_abs_difference(reference: &[f32], other: &[f32]) -> f32 {
    reference
        .iter()
        .zip(other)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f32::max)
}

#[test]
fn a_send_fed_wet_delay_decays_after_the_feeder_clip_ends() {
    let rate = 48_000.0;
    let source_frames = 480;
    let delay_frames = 960;
    let frames = 8 * delay_frames;
    let material = sine(rate, 1_000.0, 0.25, source_frames)
        .into_iter()
        .enumerate()
        .map(|(frame, sample)| {
            let phase = std::f64::consts::TAU * frame as f64 / (source_frames - 1) as f64;
            sample * (0.5 * (1.0 - phase.cos())) as f32
        })
        .collect();
    let samples = pool_of(rate, &[("burst", material)]);
    let graph = |send_level: f64| {
        json!([
            strip("create-track-strip", "feeder", 1.0, json!([])),
            strip(
                "create-bus-strip",
                "return",
                1.0,
                json!([device(
                    "echo",
                    "builtin-delay",
                    json!({ "time_ms": 20.0, "feedback": 0.5, "mix": 1.0 })
                )])
            ),
            json!({ "kind": "add-send", "trackId": "feeder", "busId": "return",
                    "tap": "post-fader", "level": send_level }),
            clip(
                "feeder",
                "burst",
                0.0,
                source_frames as f64 / f64::from(rate)
            ),
        ])
    };
    let enabled = render(&graph(1.0), &samples, rate, frames, REFERENCE_BLOCK);
    let control = render(&graph(0.0), &samples, rate, frames, REFERENCE_BLOCK);
    let rms = |window: &[f32]| {
        (window
            .iter()
            .map(|sample| f64::from(*sample).powi(2))
            .sum::<f64>()
            / window.len() as f64)
            .sqrt()
    };

    for (channel, (wet, dry)) in [(&enabled.0, &control.0), (&enabled.1, &control.1)]
        .into_iter()
        .enumerate()
    {
        assert!(
            wet.iter().chain(dry).all(|sample| sample.is_finite()),
            "channel {channel}: both prints must remain finite"
        );
        let source_rms = rms(&dry[..source_frames]);
        assert!(
            source_rms > 0.01,
            "channel {channel}: the feeder must sound"
        );
        assert_eq!(
            &wet[..delay_frames],
            &dry[..delay_frames],
            "channel {channel}: a fully wet return adds no undelayed source"
        );
        assert!(
            dry[source_frames..].iter().all(|sample| *sample == 0.0),
            "channel {channel}: the zero-send control must be silent after the clip ends"
        );

        let first_echo = rms(&wet[delay_frames..delay_frames + source_frames]);
        let second_echo = rms(&wet[2 * delay_frames..2 * delay_frames + source_frames]);
        assert!(
            (0.9..1.1).contains(&(first_echo / source_rms)),
            "channel {channel}: the first post-source echo must retain the burst level, \
             source RMS {source_rms}, first echo RMS {first_echo}"
        );
        // The delay filters its feedback, so the second echo's level is near,
        // rather than exactly, the configured 0.5 feedback at this frequency.
        let decay = second_echo / first_echo;
        assert!(
            (0.4..0.6).contains(&decay),
            "channel {channel}: the feedback echo must persist and attenuate, ratio {decay}"
        );
        let late_echo = rms(&wet[7 * delay_frames..7 * delay_frames + source_frames]);
        assert!(
            late_echo < first_echo * 0.05,
            "channel {channel}: the later return must keep decaying, \
             first echo RMS {first_echo}, late echo RMS {late_echo}"
        );
    }
}

#[test]
#[ignore = "nightly render invariance suite: run with --ignored"]
fn render_invariance_a_rich_graph_renders_bit_identical_twice() {
    let rate = 48_000.0;
    let frames = 4 * rate as usize;
    let samples = rich_pool(rate);
    let commands = rich_graph_with(&ALL_STAMPS);

    let (first_left, first_right) = render(&commands, &samples, rate, frames, REFERENCE_BLOCK);
    let (second_left, second_right) = render(&commands, &samples, rate, frames, REFERENCE_BLOCK);

    assert!(
        first_left.iter().any(|sample| sample.abs() > 0.01),
        "the print is not silent"
    );
    assert_eq!(first_difference(&first_left, &second_left), None);
    assert_eq!(first_difference(&first_right, &second_right), None);
}

/// Every block size's print against the 512-frame print, bit for bit. One line
/// per disagreement, naming the block, channel, first differing frame, both
/// values and the largest absolute difference.
fn block_size_disagreements(commands: &Value, rate: f32) -> Vec<String> {
    let frames = 4 * rate as usize;
    let samples = rich_pool(rate);
    let reference = render(commands, &samples, rate, frames, REFERENCE_BLOCK);

    let mut failures = Vec::new();
    for block in BLOCK_SIZES {
        let (left, right) = render(commands, &samples, rate, frames, block);
        for (channel, (expected, actual)) in [(&reference.0, &left), (&reference.1, &right)]
            .into_iter()
            .enumerate()
        {
            if let Some((frame, want, got)) = first_difference(expected, actual) {
                failures.push(format!(
                    "block {block} channel {channel}: first differing frame {frame} \
                     (512-block {want}, this block {got}), max abs diff {}",
                    max_abs_difference(expected, actual)
                ));
            }
        }
    }
    failures
}

/// Bit-exact is the requirement: no tolerance is asserted anywhere below.
#[test]
#[ignore = "nightly render invariance suite: run with --ignored"]
fn render_invariance_a_rich_graph_is_independent_of_block_size() {
    let failures = block_size_disagreements(&rich_graph_with(&ALL_STAMPS), 48_000.0);

    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Cross-correlation lag of `delayed` behind `reference`, in frames.
fn correlation_lag(reference: &[f32], delayed: &[f32], max_lag: usize) -> usize {
    let score = |lag: usize| -> f64 {
        reference
            .iter()
            .zip(&delayed[lag..])
            .map(|(a, b)| f64::from(*a) * f64::from(*b))
            .sum()
    };
    (0..=max_lag)
        .max_by(|a, b| score(*a).total_cmp(&score(*b)))
        .expect("a lag range")
}

/// Impulses (amplitude 0.25, below any limiter) followed by a noise burst:
/// the impulses give an unambiguous peak, the burst a correlation that only
/// one lag satisfies.
fn probe_material(rate: f32) -> Vec<f32> {
    let mut material = vec![0.0f32; (rate * 0.6) as usize];
    for frame in [3_000, 9_001, 15_777] {
        material[frame] = 0.25;
    }
    let mut noise = Noise(0xdead_beef);
    for sample in &mut material[20_000..23_000] {
        *sample = 0.1 * noise.next();
    }
    material
}

fn latency_case_graph(device_type: &str, parameters: &Value, strips: &[&str]) -> Value {
    let mut commands = Vec::new();
    for id in strips {
        let devices = if *id == "wet" {
            json!([device("d-latent", device_type, parameters.clone())])
        } else {
            json!([])
        };
        commands.push(strip("create-track-strip", id, 1.0, devices));
        commands.push(clip(id, "probe", 0.0, 0.6));
    }
    Value::Array(commands)
}

/// One latent built-in beside a dry sibling: measure the device's real delay
/// against the dry strip and hold it to what the device declared, which the
/// graph compensates the sibling by.
///
/// Per case: render the device strip alone (W), the dry strip alone (D) and
/// both together (S), all from engine frame zero.
#[test]
#[ignore = "nightly render invariance suite: run with --ignored"]
fn render_invariance_a_built_in_latent_device_nulls_against_its_declared_latency() {
    let rate = 48_000.0;
    let frames = 40_000;
    let samples = pool_of(rate, &[("probe", probe_material(rate))]);
    // The Dutch Oven is absent on purpose: every engine it can select reports
    // 0 (`PluginCore::declared_latency_frames`), and at the settings that make
    // it audible it is a reverb, whose first reflection is no latency to null.
    //
    // `extra` is the delay the device adds beyond its declared figure by
    // design: the chain's IIR stages (multiband crossovers, imager, exciter)
    // smear an impulse by 4 samples at the shipped defaults, which
    // `ProofChain::latency_samples` documents as deliberately undeclared
    // (`crates/daw-dsp/src/proof/chain.rs`, its doc and `latency_contract_tests`).
    // With those stages bypassed the chain is a pure delay, so `extra` is 0.
    let pure_delay = json!({ "lim_lookahead": 10.0, "dyn_bypass": 1.0, "img_bypass": 1.0,
                             "exc_bypass": 1.0, "dyneq_bypass": 1.0 });
    let cases = [
        ("proof-pure-delay", "proof", pure_delay, 0),
        (
            "proof-shipped-iir-stages",
            "proof",
            json!({ "lim_lookahead": 10.0 }),
            4,
        ),
        (
            "bacteria-spectral",
            "bacteria",
            json!({ "band0_spectralEnabled": 1.0 }),
            0,
        ),
    ];
    let mut failures = Vec::new();
    for (name, device_type, parameters, extra) in cases {
        let wet_graph = latency_case_graph(device_type, &parameters, &["wet"]);
        let dry_graph = latency_case_graph(device_type, &parameters, &["dry"]);
        let both_graph = latency_case_graph(device_type, &parameters, &["wet", "dry"]);

        let declared = {
            let mapped = map_unbound_batch(
                &batch(wet_graph.clone()),
                &mut GraphRegistry::default(),
                &samples,
                rate,
            )
            .expect("the device maps");
            latency_declarations(&mapped.ops)[0].2
        };
        let depth_of = |graph: &Value| {
            let mut renderer = renderer_for(graph, &samples, rate);
            renderer.settle_graph();
            let depth = renderer.master_summing_depth();
            (
                depth,
                renderer
                    .render_in_blocks(frames, REFERENCE_BLOCK)
                    .expect("legal block"),
            )
        };
        let (wet_depth, (wet, _)) = depth_of(&wet_graph);
        let (dry_depth, (dry, _)) = depth_of(&dry_graph);
        let (both_depth, (both, _)) = depth_of(&both_graph);

        let measured = correlation_lag(&dry[..24_000], &wet, 4_096);
        let device_peak = (2_900..4_000 + declared)
            .max_by(|a, b| wet[*a].abs().total_cmp(&wet[*b].abs()))
            .expect("a window");
        let dry_peak = (2_900..4_000)
            .max_by(|a, b| dry[*a].abs().total_cmp(&dry[*b].abs()))
            .expect("a window");
        println!(
            "{name}: declared {declared}, depths wet {wet_depth} dry {dry_depth} both {both_depth}, \
             correlation lag {measured}, first-impulse peak offset {}",
            device_peak as i64 - dry_peak as i64
        );

        for (holds, what) in [
            (
                wet_depth == declared,
                "the graph compensates what the device declared",
            ),
            (
                both_depth == declared,
                "the sibling is held by the declared figure",
            ),
            (dry_depth == 0, "a strip with no device is not held"),
            (
                measured == declared + extra,
                "the device's real delay is its declared figure plus the documented extra",
            ),
            (
                device_peak as i64 - dry_peak as i64 == (declared + extra) as i64,
                "the first impulse's peak moves by the declared figure plus the documented extra",
            ),
        ] {
            if !holds {
                failures.push(format!(
                    "{name}: {what} (declared {declared}, measured lag {measured}, \
                     depths wet {wet_depth} dry {dry_depth} both {both_depth})"
                ));
            }
        }

        // The dry sibling, held by the depth, is the dry strip delayed by it.
        let shifted_dry: Vec<f32> = (0..frames)
            .map(|frame| {
                if frame >= declared {
                    dry[frame - declared]
                } else {
                    0.0
                }
            })
            .collect();
        // The summed print is the two strips' prints added, the dry one held
        // by the depth. Their sum is rounded once by the master. `f32::EPSILON`
        // is 2^-23, which is two ulps below 1.0 (an ulp there is 2^-24 just
        // under it), and the measured residual is 2^-26, so the bound is loose
        // enough for rounding and tight enough to catch a misaligned sum.
        let sum_residual = (0..frames)
            .map(|frame| (both[frame] - wet[frame] - shifted_dry[frame]).abs())
            .fold(0.0f32, f32::max);
        let device_vs_dry = max_abs_difference(&wet, &shifted_dry);
        println!(
            "{name}: summed print vs strips added: max abs {sum_residual}; \
             device output vs dry shifted by the depth: max abs {device_vs_dry}"
        );
        if sum_residual >= f32::EPSILON {
            failures.push(format!(
                "{name}: the held dry sibling does not sum into the print (max abs {sum_residual})"
            ));
        }
        // Only the pure-delay chain is transparent by construction: below its
        // ceiling the limiter delays without reshaping, and its other stages
        // are bypassed. The other two process the signal by design, so their
        // residual is printed and not bounded.
        if name == "proof-pure-delay" && device_vs_dry != 0.0 {
            failures.push(format!(
                "{name}: the device does not null against the dry strip (max abs {device_vs_dry})"
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

const RATES: [f32; 3] = [44_100.0, 48_000.0, 96_000.0];

/// Times in seconds at which `channel` crosses `level` upward, each placed by
/// linear interpolation between the two frames that straddle it.
fn upward_crossings(channel: &[f32], rate: f32, level: f32) -> Vec<f64> {
    channel
        .windows(2)
        .enumerate()
        .filter(|(_, pair)| pair[0] < level && pair[1] >= level)
        .map(|(frame, pair)| {
            let fraction = f64::from(level - pair[0]) / f64::from(pair[1] - pair[0]);
            (frame as f64 + fraction) / f64::from(rate)
        })
        .collect()
}

/// One strip carrying one source, optionally through one device, rendered at
/// `rate` from material generated at `rate`.
fn single_strip_left(
    rate: f32,
    material: Vec<f32>,
    gain: f64,
    devices: Value,
    stamps: &[Value],
    seconds: f64,
) -> Vec<f32> {
    let samples = pool_of(rate, &[("source", material)]);
    let mut commands = vec![
        strip("create-track-strip", "t", gain, devices),
        clip("t", "source", 0.0, seconds),
    ];
    commands.extend(stamps.iter().cloned());
    let frames = (f64::from(rate) * seconds) as usize;
    render(
        &Value::Array(commands),
        &samples,
        rate,
        frames,
        REFERENCE_BLOCK,
    )
    .0
}

/// The same musical content at three sample rates reads the same: level,
/// pitch, a ramp's midpoint and an LFO's period, all measured on the print.
#[test]
#[ignore = "nightly render invariance suite: run with --ignored"]
fn render_invariance_tone_and_musical_time_agree_across_sample_rates() {
    const SECONDS: f64 = 3.0;
    const TONE_HZ: f64 = 1_000.5;
    const TONE_PEAK: f32 = 0.5;
    // The slowest rate's sample period.
    let slowest_period = 1.0 / 44_100.0;
    // A tenth of the fastest rate's sample period.
    let ramp_bound = 1.0 / 960_000.0;

    let mut report = Vec::new();
    let (mut levels, mut pitches, mut midpoints, mut lfo_periods) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for rate in RATES {
        let frames = (f64::from(rate) * SECONDS) as usize;

        // Tone: a sine generated at this rate through a unity strip.
        let tone = single_strip_left(
            rate,
            sine(rate, TONE_HZ, TONE_PEAK, frames),
            1.0,
            json!([]),
            &[],
            SECONDS,
        );
        // Two seconds from 0.5 s hold 2001 whole cycles at every rate, so the
        // window's RMS is the sine's exactly, up to f32 rounding.
        let window = &tone[(rate as usize / 2)..(rate as usize / 2 + 2 * rate as usize)];
        let rms = (window.iter().map(|s| f64::from(*s).powi(2)).sum::<f64>() / window.len() as f64)
            .sqrt();
        let crossings = upward_crossings(window, rate, 0.0);
        let hz = (crossings.len() - 1) as f64 / (crossings[crossings.len() - 1] - crossings[0]);
        levels.push(rms);
        pitches.push(hz);

        // Ramp: DC through a fader writing 0 -> 1 over 0.2 s..0.6 s; the
        // output is the fader's own value, so 0.5 is the ramp's midpoint.
        let ramp_print = single_strip_left(
            rate,
            vec![1.0; frames],
            0.0,
            json!([]),
            &[ramp(
                json!({ "kind": "track-fader", "trackId": "t" }),
                1.0,
                0.2,
                0.6,
            )],
            SECONDS,
        );
        let midpoint = upward_crossings(&ramp_print, rate, 0.5)[0];
        midpoints.push(midpoint);

        // LFO: DC through a tremolo at 4 Hz, full depth, so the output is
        // 1 + sin(2 pi 4 t) and each upward crossing of 1.0 starts a period.
        let lfo_print = single_strip_left(
            rate,
            vec![1.0; frames],
            1.0,
            json!([device(
                "d-trem",
                "builtin-tremolo",
                json!({ "rate_hz": 4.0, "depth": 1.0 })
            )]),
            &[],
            SECONDS,
        );
        let starts = upward_crossings(&lfo_print, rate, 1.0);
        let cycles = (starts.len() - 1) as f64;
        lfo_periods.push((starts[starts.len() - 1] - starts[0]) / cycles);

        println!(
            "{rate} Hz: rms {rms:.9}, tone {hz:.6} Hz, ramp midpoint {midpoint:.7} s, \
             lfo period {:.9} s",
            lfo_periods[lfo_periods.len() - 1]
        );
    }

    let spread = |values: &[f64]| {
        values.iter().cloned().fold(f64::MIN, f64::max)
            - values.iter().cloned().fold(f64::MAX, f64::min)
    };
    let mut check = |what: &str, spread: f64, bound: f64| {
        if spread > bound {
            report.push(format!(
                "{what}: spread across rates {spread:e} exceeds {bound:e}"
            ));
        }
    };
    // Whole cycles over the window make every rate's RMS the sine's. The
    // windows are 88.2k, 96k and 192k samples, the sum is f64, and the spread
    // comes from f32 sample quantization: 1e-6 is far above it and far below
    // any gain error (a 0.01 dB error is about 4e-4 absolute at 0.35).
    check("tone rms", spread(&levels), 1e-6);
    // First-to-last crossing over 2000 periods with linear interpolation:
    // the interpolation error is a few thousandths of a frame per crossing
    // (sine curvature at 1 kHz), over 2 s, so well inside 0.001 Hz.
    check("tone frequency", spread(&pitches), 1e-3);
    // The ramp edges (0.2 s and 0.6 s) are whole frames at every rate and the
    // ramp is linear, so the interpolated midpoint is exact up to f32 gain
    // rounding (about 2.4e-8 s). A tenth of a 96 kHz frame is far above that
    // and fails a ramp that lands even one frame late at any rate.
    check("ramp midpoint", spread(&midpoints), ramp_bound);
    // The upward crossings run 0.25 ... 2.75 s, so 10 periods are counted, and
    // each end carries at most one slowest-rate frame of error: 2 frames over
    // 10 periods.
    check(
        "lfo period",
        spread(&lfo_periods),
        2.0 * slowest_period / 10.0,
    );
    // The same bounds held against the generated tone itself, so an error
    // shared by every rate fails too: a sine of peak 0.5 has RMS 0.5/sqrt(2).
    let expected_rms = f64::from(TONE_PEAK) / std::f64::consts::SQRT_2;
    for ((rate, rms), hz) in RATES.iter().zip(&levels).zip(&pitches) {
        if (rms - expected_rms).abs() > 1e-6 {
            report.push(format!("{rate} Hz: tone rms {rms} is not {expected_rms}"));
        }
        if (hz - TONE_HZ).abs() > 1e-3 {
            report.push(format!(
                "{rate} Hz: tone frequency {hz} Hz is not {TONE_HZ} Hz"
            ));
        }
    }
    for (rate, midpoint) in RATES.iter().zip(&midpoints) {
        if (midpoint - 0.4).abs() > ramp_bound {
            report.push(format!(
                "{rate} Hz: ramp midpoint {midpoint} s is not 0.4 s (within {ramp_bound:e} s)"
            ));
        }
    }
    for (rate, period) in RATES.iter().zip(&lfo_periods) {
        if (period - 0.25).abs() > 2.0 * slowest_period / 10.0 {
            report.push(format!("{rate} Hz: lfo period {period} s is not 0.25 s"));
        }
    }
    assert!(report.is_empty(), "{}", report.join("\n"));
}
