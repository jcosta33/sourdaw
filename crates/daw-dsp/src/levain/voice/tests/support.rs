use super::super::super::types::*;
use super::super::super::zone::SamplePool;
use super::super::LevainVoice;

pub(super) const SAMPLE_RATE: f32 = 44100.0;

/// Put a voice in Release with its envelope at roughly `level_target`,
/// driving the real stage machine rather than writing `level` by hand, and
/// leaving `energy` alone so the two readings can be varied independently.
pub(super) fn releasing_at(level_target: f32) -> LevainVoice {
    let mut voice = LevainVoice::new(SAMPLE_RATE);
    voice.active = true;
    voice.velocity = 100;
    voice.amp_env.configure(&AdsrParams {
        attack: 0.0,
        decay: 0.0,
        sustain: 1.0,
        release: 0.05,
    });
    voice.amp_env.trigger();
    while voice.amp_env.current_level() < 1.0 {
        voice.amp_env.tick();
    }
    voice.amp_env.release();
    while voice.amp_env.current_level() > level_target {
        voice.amp_env.tick();
    }
    assert!(
        voice.amp_env.is_releasing(),
        "helper must leave the voice in Release, not idled at {}",
        voice.amp_env.current_level()
    );
    voice
}

/// One-channel sample: `head_frames` of recorded silence, then a
/// full-scale body. The shape of a struck instrument whose recording
/// opens below the noise floor.
pub(super) fn silent_headed_sample(head_frames: u32, body_frames: u32) -> (SamplePool, Zone) {
    let frames = head_frames + body_frames;
    let data: Vec<f32> = (0..frames)
        .map(|frame| {
            if frame < head_frames {
                0.0
            } else {
                let seconds = (frame - head_frames) as f32 / SAMPLE_RATE;
                (seconds * 220.0 * std::f32::consts::TAU).sin()
            }
        })
        .collect();
    let mut pool = SamplePool::new();
    let sample_id = pool
        .add(data, frames, 1, SAMPLE_RATE)
        .expect("test sample should fit the pool");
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
            loop_mode: LoopMode::NoLoop,
            loop_start: 0,
            loop_end: frames,
            loop_crossfade: 0,
        },
        amp_env: AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 1.0,
        },
        gain_db: 0.0,
    };
    (pool, zone)
}

/// A one-shot sine sample decoded at `source_rate`, plus a zone whose root
/// is `root_key`: the shape every rate-family probe below plays.
pub(super) fn tonal_sample(
    source_rate: f32,
    seconds: f32,
    freq: f32,
    root_key: u8,
) -> (SamplePool, Zone) {
    let frames = (seconds * source_rate).round() as u32;
    let data: Vec<f32> = (0..frames)
        .map(|frame| ((frame as f32 / source_rate) * freq * std::f32::consts::TAU).sin())
        .collect();
    let mut pool = SamplePool::new();
    let sample_id = pool
        .add(data, frames, 1, source_rate)
        .expect("test sample should fit the pool");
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
            root_key,
            tune_cents: 0,
            start: 0,
            end: frames,
            loop_mode: LoopMode::NoLoop,
            loop_start: 0,
            loop_end: frames,
            loop_crossfade: 0,
        },
        amp_env: AdsrParams {
            attack: 0.001,
            decay: 0.001,
            sustain: 1.0,
            release: 0.001,
        },
        gain_db: 0.0,
    };
    (pool, zone)
}

/// Output frames a voice spends consuming its whole source — the issue's
/// source-frame probe read backwards. Renders every frame and returns
/// them, so the same pass measures the pitch a listener hears. The count
/// stops when the playhead, not the release tail, is spent.
pub(super) fn render_until_playback_spent(
    voice: &mut LevainVoice,
    pool: &SamplePool,
    cap: usize,
) -> Vec<f32> {
    let mut out = Vec::with_capacity(cap);
    while voice.playback[0].active {
        out.push(voice.tick(pool)[0].0);
        assert!(out.len() <= cap, "playback never ended within {cap} frames");
    }
    out
}

/// Rising crossings per output second over a rendered window — the pitch a
/// listener measures, floored so interpolation ripple cannot count.
pub(super) fn rendered_hz(samples: &[f32], output_rate: f32) -> f32 {
    let peak = samples.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(
        peak > 1e-3,
        "render was silent (peak {peak}); nothing to measure"
    );
    let floor = peak * 0.25;
    let mut crossings = 0;
    let mut armed = false;
    for sample in samples {
        if *sample < -floor {
            armed = true;
        } else if *sample > floor && armed {
            crossings += 1;
            armed = false;
        }
    }
    crossings as f32 * output_rate / samples.len() as f32
}
