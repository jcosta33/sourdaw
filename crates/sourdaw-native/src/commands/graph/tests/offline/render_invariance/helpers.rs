use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, strip_state};
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use serde_json::json;
use serde_json::Value;

/// Reference block size: the one `OfflineRenderer::render` uses.
pub(super) const REFERENCE_BLOCK: usize = 512;

/// Largest block the live engine can hand `process_block`
/// (`MAX_CALLBACK_FRAMES`), which `render_in_blocks` refuses to exceed.
pub(super) const LARGEST_BLOCK: usize = daw_engine::audio_thread::MAX_CALLBACK_FRAMES;

/// Powers of two up to the live ceiling, plus odd sizes not aligned to the
/// 512-frame reference, which is what detecting a block-grain dependence
/// relies on.
pub(super) const BLOCK_SIZES: [usize; 9] = [32, 64, 128, 1024, 2048, LARGEST_BLOCK, 37, 441, 1000];

pub(super) struct Noise(u32);

impl Noise {
    /// xorshift32 with a fixed seed: deterministic white noise in [-1, 1).
    fn next(&mut self) -> f32 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        (self.0 as f32 / u32::MAX as f32) * 2.0 - 1.0
    }
}

pub(super) fn sine(rate: f32, hz: f64, amplitude: f32, frames: usize) -> Vec<f32> {
    (0..frames)
        .map(|frame| {
            amplitude * (std::f64::consts::TAU * hz * frame as f64 / f64::from(rate)).sin() as f32
        })
        .collect()
}

/// A sine with a noise burst on its second half-second and a few impulses, so
/// every stage has tonal, broadband and transient material to disagree about.
pub(super) fn lead_material(rate: f32, frames: usize) -> Vec<f32> {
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

pub(super) fn pad_material(rate: f32, frames: usize) -> Vec<f32> {
    let mut noise = Noise(0x1234_5678);
    sine(rate, 98.1, 0.25, frames)
        .into_iter()
        .map(|sample| sample + 0.08 * noise.next())
        .collect()
}

pub(super) fn pool_of(rate: f32, sources: &[(&str, Vec<f32>)]) -> TimelineSamplePool {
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

pub(super) fn strip(kind: &str, id: &str, gain: f64, devices: Value) -> Value {
    let id_key = if kind == "create-bus-strip" {
        "busId"
    } else {
        "trackId"
    };
    json!({ "kind": kind, id_key: id, "name": id, "state": strip_state(gain),
            "devices": devices, "honorMuted": true, "contributesAudio": true })
}

pub(super) fn device(id: &str, device_type: &str, parameter_values: Value) -> Value {
    json!({ "id": id, "type": device_type, "bypassed": false, "parameterValues": parameter_values })
}

pub(super) fn clip(track: &str, source: &str, start: f64, duration: f64) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track, "source": { "sourceId": source },
        "startTime": start, "sourceOffsetSeconds": 0, "durationSeconds": duration,
        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
}

pub(super) fn ramp(target: Value, value: f64, start: f64, land: f64) -> Value {
    json!({ "kind": "write-parameter", "target": target,
            "write": { "shape": "ramp-to", "value": value, "startTime": start, "landTime": land } })
}

/// The realistic graph: a modulated, delayed lead with a send to a delay bus,
/// a latent mastering chain on a panned pad beside a dry sibling, and stamped
/// writes at frames not aligned to the 512-frame reference block.
pub(super) fn rich_graph() -> Value {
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
pub(super) enum Stamps {
    Fader,
    Pan,
    SendLevel,
}

pub(super) const ALL_STAMPS: [Stamps; 3] = [Stamps::Fader, Stamps::Pan, Stamps::SendLevel];

pub(super) fn stamp_commands(family: Stamps) -> Vec<Value> {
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
pub(super) fn rich_graph_with(families: &[Stamps]) -> Value {
    let mut commands = rich_graph().as_array().cloned().expect("an array");
    commands.extend(families.iter().flat_map(|family| stamp_commands(*family)));
    Value::Array(commands)
}

pub(super) fn rich_pool(rate: f32) -> TimelineSamplePool {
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
pub(super) fn render(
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

pub(super) fn renderer_for(
    commands: &Value,
    samples: &TimelineSamplePool,
    rate: f32,
) -> OfflineRenderer {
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
pub(super) fn first_difference(reference: &[f32], other: &[f32]) -> Option<(usize, f32, f32)> {
    reference
        .iter()
        .zip(other)
        .position(|(a, b)| a.to_bits() != b.to_bits())
        .map(|frame| (frame, reference[frame], other[frame]))
}

pub(super) fn max_abs_difference(reference: &[f32], other: &[f32]) -> f32 {
    reference
        .iter()
        .zip(other)
        .map(|(a, b)| (a - b).abs())
        .fold(0.0, f32::max)
}

/// Every block size's print against the 512-frame print, bit for bit. One line
/// per disagreement, naming the block, channel, first differing frame, both
/// values and the largest absolute difference.
pub(super) fn block_size_disagreements(commands: &Value, rate: f32) -> Vec<String> {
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

/// Cross-correlation lag of `delayed` behind `reference`, in frames.
pub(super) fn correlation_lag(reference: &[f32], delayed: &[f32], max_lag: usize) -> usize {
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
pub(super) fn probe_material(rate: f32) -> Vec<f32> {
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

pub(super) fn latency_case_graph(device_type: &str, parameters: &Value, strips: &[&str]) -> Value {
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

pub(super) const RATES: [f32; 3] = [44_100.0, 48_000.0, 96_000.0];

/// Times in seconds at which `channel` crosses `level` upward, each placed by
/// linear interpolation between the two frames that straddle it.
pub(super) fn upward_crossings(channel: &[f32], rate: f32, level: f32) -> Vec<f64> {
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
pub(super) fn single_strip_left(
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
