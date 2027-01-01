pub(super) use std::sync::Arc;

pub(super) use super::super::{LevainEngine, RetiredBank};
pub(super) use crate::levain::humanize::Humanizer;
pub(super) use crate::levain::legato::LegatoTransitionStore;
pub(super) use crate::levain::types::{
    AdsrParams, CcCurve, Dynamic, HumanizeConfig, KeyRange, LegatoTransition, LoopMode, SampleRef,
    TransitionType, VelRange, Zone, MAX_ARTICULATIONS,
};
pub(super) use crate::levain::voice::crossfade_rate_for;
pub(super) use crate::levain::zone::ZoneMap;

pub(super) const SAMPLE_RATE: f32 = 48_000.0;
pub(super) const SAMPLE_FRAMES: u32 = 4_800;
/// Sawtooth period in frames — 200 Hz at 48 kHz, and an exact divisor of
/// `SAMPLE_FRAMES` so the loop point is click-free.
pub(super) const PERIOD_FRAMES: u32 = 240;

/// A Levain engine holding one looped 200 Hz sawtooth zone across the whole
/// keyboard. Real sample playback, so bend/pressure/timbre are measurable
/// on the rendered output rather than on the fallback tone.
pub(super) fn engine_with_sawtooth_zone() -> LevainEngine {
    engine_with_sawtooth_zone_voices(8)
}

pub(super) fn engine_with_sawtooth_zone_voices(max_voices: usize) -> LevainEngine {
    engine_with_sawtooth_envelope(
        max_voices,
        AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.2,
        },
        SAMPLE_FRAMES,
    )
}

/// The same single-zone sawtooth engine with a caller-chosen amplitude
/// envelope, so the Attack/Release macros have a per-zone ADSR to offset,
/// and a caller-chosen sample length. A released voice leaves its sustain
/// loop and plays out what is left of the recording (SFZ `loop_sustain`),
/// so a fixture that measures the *envelope's* fall has to hold enough
/// recording for the envelope, not the sample end, to be what ends the
/// note.
pub(super) fn engine_with_sawtooth_envelope(
    max_voices: usize,
    amp_env: AdsrParams,
    frames: u32,
) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, max_voices);
    let data: Vec<f32> = (0..frames)
        .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
        .collect();
    let sample_id = engine
        .add_sample(data, frames, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    engine.add_zone(Zone {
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
        amp_env,
        gain_db: 0.0,
    });
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");
    engine
}

pub(super) fn render(engine: &mut LevainEngine, blocks: usize) -> Vec<f32> {
    let mut collected = Vec::with_capacity(blocks * 128);
    let mut left = [0.0f32; 128];
    let mut right = [0.0f32; 128];
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        engine.process_block(&mut left, &mut right, &[]);
        collected.extend_from_slice(&left);
    }
    collected
}

pub(super) fn render_stereo(engine: &mut LevainEngine, blocks: usize) -> (Vec<f32>, Vec<f32>) {
    let mut left_out = Vec::with_capacity(blocks * 128);
    let mut right_out = Vec::with_capacity(blocks * 128);
    let mut left = [0.0f32; 128];
    let mut right = [0.0f32; 128];
    for _ in 0..blocks {
        left.fill(0.0);
        right.fill(0.0);
        engine.process_block(&mut left, &mut right, &[]);
        left_out.extend_from_slice(&left);
        right_out.extend_from_slice(&right);
    }
    (left_out, right_out)
}

pub(super) fn zero_crossings(samples: &[f32]) -> usize {
    samples
        .windows(2)
        .filter(|pair| (pair[0] < 0.0) != (pair[1] < 0.0))
        .count()
}

pub(super) fn rms(samples: &[f32]) -> f32 {
    let sum: f32 = samples.iter().map(|value| value * value).sum();
    (sum / samples.len() as f32).sqrt()
}

/// Amplitude of one tone in a window holding whole cycles of it.
pub(super) fn tone_amplitude(samples: &[f32], hz: f32) -> f32 {
    let omega = std::f32::consts::TAU * hz / SAMPLE_RATE;
    let (mut sine, mut cosine) = (0.0_f32, 0.0_f32);
    for (index, sample) in samples.iter().enumerate() {
        let phase = omega * index as f32;
        sine += sample * phase.sin();
        cosine += sample * phase.cos();
    }
    let magnitude = (sine * sine + cosine * cosine).sqrt();
    2.0 * magnitude / samples.len() as f32
}

/// Every active voice at `note` as (channel, held, bend semitones).
pub(super) fn active_voices_at(engine: &LevainEngine, note: u8) -> Vec<(u8, bool, f32)> {
    engine
        .voice_pool
        .voices
        .iter()
        .filter(|voice| voice.active && voice.note == note)
        .map(|voice| (voice.channel, voice.held, voice.expr_bend_semitones))
        .collect()
}

pub(super) fn wide_zone(id: u32, sample_id: u32, vel: VelRange, is_release: bool) -> Zone {
    Zone {
        id,
        key: KeyRange { lo: 0, hi: 127 },
        vel,
        articulation: 0,
        rr_pos: 0,
        rr_len: 1,
        mic: 0,
        is_release,
        sample: SampleRef {
            sample_id,
            root_key: 60,
            tune_cents: 0,
            start: 0,
            end: SAMPLE_FRAMES,
            loop_mode: LoopMode::Forward,
            loop_start: 0,
            loop_end: SAMPLE_FRAMES,
            loop_crossfade: 0,
        },
        amp_env: AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.2,
        },
        gain_db: 0.0,
    }
}

/// A note whose velocity layers each carry their own tone, so which layer
/// is sounding reads from the output's frequency content or its level.
pub(super) fn velocity_layered_engine(layers: &[(f32, VelRange)]) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("humanize", 0.0);
    for (index, &(frequency, velocity)) in layers.iter().enumerate() {
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin())
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        engine.add_zone(wide_zone(index as u32, sample_id, velocity, false));
    }
    engine.build_zone_map(1, 1).expect("zone map should build");
    engine
}

/// A shipped string sustain shape: two velocity layers at 110 Hz (0-63)
/// and 440 Hz (64-127) on one note.
pub(super) fn two_velocity_layer_engine() -> LevainEngine {
    velocity_layered_engine(&[
        (110.0, VelRange { lo: 0, hi: 63 }),
        (440.0, VelRange { lo: 64, hi: 127 }),
    ])
}

/// Drive CC1 to `value` and snap the smoothed position to its S-curved
/// target, the settled weighting for that CC1. This is the production
/// reset_cc1_step seam, so the weighting-law tests need not wait out the
/// crossfade time constant.
pub(super) fn settled_cc1(engine: &mut LevainEngine, value: u8) {
    engine.handle_cc(1, value);
    let target = engine.expression.crossfader.cc1_target();
    engine.expression.crossfader.reset_cc1_step(target);
}

/// Render `total` frames as `block`-sized `process_block` calls (the
/// unsegmented/native cadence).
pub(super) fn render_frames_in_blocks(engine: &mut LevainEngine, total: usize, block: usize) {
    let mut left = [0.0_f32; 1024];
    let mut right = [0.0_f32; 1024];
    let mut remaining = total;
    while remaining > 0 {
        let frames = block.min(remaining);
        left[..frames].fill(0.0);
        right[..frames].fill(0.0);
        engine.process_block(&mut left[..frames], &mut right[..frames], &[]);
        remaining -= frames;
    }
}

/// A layered bank whose takes can differ in mic, key range and recording
/// length. Humanization is off so the recording positions are exact.
pub(super) fn layered_engine(
    mics: usize,
    takes: &[(u8, f32, VelRange, KeyRange, u32)],
) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
    engine.set_param("humanize", 0.0);
    for (zone_id, &(mic, frequency, velocity, keys, frames)) in takes.iter().enumerate() {
        let data: Vec<f32> = (0..frames)
            .map(|frame| (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin())
            .collect();
        let sample_id = engine
            .add_sample(data, frames, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(zone_id as u32, sample_id, velocity, false);
        zone.mic = mic;
        zone.key = keys;
        zone.sample.end = frames;
        zone.sample.loop_end = frames;
        engine.add_zone(zone);
    }
    engine
        .build_zone_map(1, mics)
        .expect("zone map should build");
    engine
}

pub(super) fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0_f32, |acc, value| acc.max(value.abs()))
}

/// A struck bar: the whole natural ringdown is in the recording and there
/// is no loop. All three shipped percussion banks are exactly this —
/// marimba, glockenspiel and timpani each declare `sustain` zones with
/// `loopMode: "none"` and `release: 0.5`, so they take the family scale on
/// a zone whose sample stops of its own accord.
pub(super) fn engine_with_percussion_one_shot(
    instrument_id: &str,
    max_voices: usize,
    ring_frames: u32,
) -> LevainEngine {
    let mut engine = LevainEngine::new(SAMPLE_RATE, max_voices);
    engine.begin_sample_bank(instrument_id);
    let data: Vec<f32> = (0..ring_frames)
        .map(|frame| {
            let ringdown = 1.0 - frame as f32 / ring_frames as f32;
            ((frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0) * ringdown
        })
        .collect();
    let sample_id = engine
        .add_sample(data, ring_frames, 1, SAMPLE_RATE)
        .expect("test sample should fit the bank");
    let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
    zone.sample.end = ring_frames;
    zone.sample.loop_mode = LoopMode::NoLoop;
    zone.amp_env.release = 0.5;
    engine.add_zone(zone);
    engine
        .build_zone_map(1, 1)
        .expect("test zone map should build");
    assert!(
        engine.commit_sample_bank(),
        "the staged test bank should commit"
    );
    engine
}

/// First rendered frame that is not silent.
pub(super) fn onset_frame(samples: &[f32]) -> Option<usize> {
    samples.iter().position(|sample| sample.abs() > 1e-6)
}

/// A sawtooth engine with humanize off, so the ensemble attack spread is
/// the only onset offset in play.
pub(super) fn ensemble_engine(ensemble_timing: bool) -> LevainEngine {
    let mut engine = engine_with_sawtooth_zone();
    engine.set_param("humanize", 0.0);
    engine.set_param("ensemble_timing", if ensemble_timing { 1.0 } else { 0.0 });
    engine
}

pub(super) fn render_lone_note(note: u8, ensemble_timing: bool) -> Vec<f32> {
    let mut engine = ensemble_engine(ensemble_timing);
    engine.note_on(note, 100);
    render(&mut engine, 12)
}
