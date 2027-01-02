use daw_engine::audio_thread::MAX_CALLBACK_FRAMES;
use daw_engine::midi::note_store::{MidiNoteStore, TimedMidiNote};
use daw_engine::offline::{OfflineCommandError, OfflineRenderer};
use daw_engine::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use daw_engine::plugin_slot::{MidiChannelMessage, MidiNoteEvent, TransportState};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore, StockModulationKind};
use daw_engine::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, ChainEntry, ClipPlacement, ClipPlayback,
    DeviceKind, RampShape, SendTap, TimelineBus, TimelineClip, TimelineRtDiagnosticsSnapshot,
    TimelineTrack, MAX_TIMELINE_TRACKS,
};
use std::sync::Arc;
use std::time::Instant;

struct BenchConfig {
    tracks: usize,
    seed: u32,
    buffer_sizes: Vec<usize>,
    duration_seconds: f64,
    sample_rate: u32,
}

struct Mulberry32(u32);

impl Mulberry32 {
    fn next_u32(&mut self) -> u32 {
        self.0 = self.0.wrapping_add(0x6D2B_79F5);
        let mut mixed = (self.0 ^ (self.0 >> 15)).wrapping_mul(1 | self.0);
        mixed = mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(61 | mixed)) ^ mixed;
        mixed ^ (mixed >> 14)
    }

    fn next_f32(&mut self) -> f32 {
        (f64::from(self.next_u32()) / 4_294_967_296.0) as f32
    }

    fn next_usize(&mut self, max_exclusive: usize) -> usize {
        if max_exclusive <= 1 {
            0
        } else {
            ((u64::from(self.next_u32()) * max_exclusive as u64) >> 32) as usize
        }
    }
}

fn parse_args() -> Result<BenchConfig, String> {
    let mut cfg = BenchConfig {
        tracks: 30,
        seed: 11028,
        buffer_sizes: vec![64, 128, 256, 512],
        duration_seconds: 2.0,
        sample_rate: 48_000,
    };
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut idx = 0;
    while idx < args.len() {
        let flag = args[idx].as_str();
        let val = args.get(idx + 1).ok_or_else(|| format!("missing {flag}"))?;
        match flag {
            "--tracks" => cfg.tracks = val.parse().map_err(|e| format!("--tracks: {e}"))?,
            "--seed" => cfg.seed = val.parse().map_err(|e| format!("--seed: {e}"))?,
            "--duration-seconds" => {
                cfg.duration_seconds = val.parse().map_err(|e| format!("--duration: {e}"))?;
            }
            "--sample-rate" => {
                cfg.sample_rate = val.parse().map_err(|e| format!("--sample-rate: {e}"))?;
            }
            "--buffer-sizes" => {
                cfg.buffer_sizes = val
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|p| {
                        p.parse::<usize>()
                            .map_err(|e| format!("bad buffer '{p}': {e}"))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                if cfg.buffer_sizes.is_empty()
                    || cfg
                        .buffer_sizes
                        .iter()
                        .any(|&n| n == 0 || n > MAX_CALLBACK_FRAMES)
                {
                    return Err(format!("buffer sizes must be in 1..={MAX_CALLBACK_FRAMES}"));
                }
            }
            other => return Err(format!("unknown argument '{other}'")),
        }
        idx += 2;
    }
    if cfg.tracks == 0
        || !cfg.duration_seconds.is_finite()
        || cfg.duration_seconds <= 0.0
        || cfg.sample_rate < 8_000
    {
        return Err(String::from(
            "invalid tracks, duration-seconds, or sample-rate",
        ));
    }
    Ok(cfg)
}

fn push_cmd(r: &mut OfflineRenderer, cmd: GraphCommand) -> Result<(), String> {
    r.push(cmd)
        .map_err(|e| format!("graph command failed: {e}"))
}

fn make_waveform(sample_rate: u32, frames: usize, freq_hz: f32) -> (Arc<[f32]>, Arc<[f32]>) {
    let sr = sample_rate as f32;
    let (mut left, mut right) = (Vec::with_capacity(frames), Vec::with_capacity(frames));
    for idx in 0..frames {
        let phase = 2.0 * std::f32::consts::PI * freq_hz * (idx as f32 / sr);
        let sample = 0.22 * phase.sin() + 0.08 * (phase * 2.0).sin();
        left.push(sample);
        right.push(sample * 0.92);
    }
    (left.into(), right.into())
}

fn timed_note(at_frame: u64, note: u8, velocity: u8, is_note_on: bool) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: MidiNoteEvent {
            note,
            velocity,
            is_note_on,
            message: MidiChannelMessage::Note,
            ..MidiNoteEvent::channel_message(0, MidiChannelMessage::Note)
        },
    }
}

fn attach_device(
    r: &mut OfflineRenderer,
    fx_type: BuiltinEffectType,
    effect_id: usize,
    strip_id: usize,
    index: usize,
    is_bus: bool,
) -> Result<bool, String> {
    let is_gen = !is_bus && fx_type.sounds_notes();
    let body = PluginCore::builtin(fx_type, r.sample_rate()).map_err(|e| format!("init: {e:?}"))?;
    match r.push(GraphCommand::AddDetachedEffect(
        effect_id,
        body,
        is_gen.then(MidiNoteStore::new),
    )) {
        Ok(()) => {}
        Err(OfflineCommandError::EffectTableFull) => return Ok(false),
        Err(e) => return Err(format!("effect failed: {e}")),
    }
    let kind = if is_gen {
        DeviceKind::Generator
    } else {
        DeviceKind::Effect
    };
    let entry = ChainEntry { effect_id, kind };
    let hold = entry.input_hold();
    let cmd = if is_bus {
        GraphCommand::InsertBusDevice {
            bus_id: strip_id,
            entry,
            index,
            hold,
        }
    } else {
        GraphCommand::InsertTrackDevice {
            track_id: strip_id,
            entry,
            index,
            hold,
        }
    };
    push_cmd(r, cmd).map(|()| true)
}

fn push_gain_ramps(
    r: &mut OfflineRenderer,
    track_id: usize,
    half_dur: u32,
    gain_a: f32,
    gain_b: f32,
) -> Result<(), String> {
    let target = AutomationTarget::TrackGain(track_id);
    for (at_frame, value, replace) in [(0, gain_a, true), (u64::from(half_dur), gain_b, false)] {
        let ev = AutomationEvent {
            at_frame,
            duration_frames: half_dur,
            value,
            shape: RampShape::Linear,
        };
        let write = if replace {
            AutomationWrite::Replace(ev)
        } else {
            AutomationWrite::Append(ev)
        };
        push_cmd(r, GraphCommand::AutomateParam { target, write })?;
    }
    Ok(())
}

fn build_graph(
    cfg: &BenchConfig,
) -> Result<(OfflineRenderer, TimelineRtDiagnosticsSnapshot), String> {
    let sr = cfg.sample_rate as f32;
    let total_frames = (cfg.duration_seconds * f64::from(cfg.sample_rate)).round() as usize;
    let mut r = OfflineRenderer::new(sr, cfg.tracks.saturating_mul(14).saturating_add(32));
    let mut prng = Mulberry32(cfg.seed);
    let effects = [
        BuiltinEffectType::StockEq,
        BuiltinEffectType::StockFilter,
        BuiltinEffectType::Gluten,
        BuiltinEffectType::Crust,
        BuiltinEffectType::StockDelay,
        BuiltinEffectType::TransientShaper,
        BuiltinEffectType::StockBitcrusher,
        BuiltinEffectType::StockModulation(StockModulationKind::Tremolo),
    ];
    let bus_effects = [BuiltinEffectType::DutchOven, BuiltinEffectType::StockDelay];
    let mut next_fx = 1usize;
    for (idx, fx_type) in bus_effects.iter().enumerate() {
        let bus_id = idx + 1;
        push_cmd(&mut r, GraphCommand::AddBus(TimelineBus::new(bus_id)))?;
        attach_device(&mut r, *fx_type, next_fx, bus_id, 0, true)?;
        next_fx += 1;
    }
    let pool = [
        make_waveform(cfg.sample_rate, total_frames.max(4096), 110.0),
        make_waveform(cfg.sample_rate, total_frames.max(4096), 220.0),
        make_waveform(cfg.sample_rate, total_frames.max(4096), 330.0),
    ];
    let mut next_clip = 1usize;
    let half_dur = (total_frames / 2).max(1) as u32;
    for track_idx in 0..cfg.tracks {
        let track_id = track_idx + 1;
        push_cmd(&mut r, GraphCommand::AddTrack(TimelineTrack::new(track_id)))?;
        let mut chain_idx = 0usize;
        if track_idx % 2 == 1 {
            let inst = if (track_idx / 2) % 2 == 0 {
                BuiltinEffectType::Fermenter
            } else {
                BuiltinEffectType::GrandBoule
            };
            let inst_id = next_fx;
            next_fx += 1;
            if attach_device(&mut r, inst, inst_id, track_id, chain_idx, false)? {
                chain_idx += 1;
                let step = (total_frames / 4).max(1) as u64;
                let mut notes = Vec::with_capacity(8);
                for n in 0..4u64 {
                    let start = n * step;
                    let end = (start + step / 2).min(total_frames as u64).max(start + 1);
                    let pitch = 48 + (prng.next_usize(24) as u8);
                    notes.push(timed_note(start, pitch, 96, true));
                    notes.push(timed_note(end, pitch, 0, false));
                }
                notes.sort_by_key(|item| item.at_frame);
                push_cmd(
                    &mut r,
                    GraphCommand::ScheduleMidiNotes {
                        plugin_id: inst_id,
                        notes: notes.into_boxed_slice(),
                    },
                )?;
            }
        } else {
            let (left, right) = &pool[prng.next_usize(pool.len())];
            let clip_len = (total_frames / 2).max(1) as u64;
            for slot in 0..2u64 {
                let place = ClipPlacement {
                    start_frame: slot * clip_len,
                    source_offset_frames: 0,
                    length_frames: clip_len,
                };
                let pb = ClipPlayback::at_gain(0.55 + 0.3 * prng.next_f32());
                let clip =
                    TimelineClip::new(next_clip, Arc::clone(left), Arc::clone(right), place, pb);
                next_clip += 1;
                push_cmd(&mut r, GraphCommand::AddClip(track_id, clip))?;
            }
        }
        for _ in 0..2 {
            let fx = effects[prng.next_usize(effects.len())];
            if attach_device(&mut r, fx, next_fx, track_id, chain_idx, false)? {
                chain_idx += 1;
            }
            next_fx += 1;
        }
        let delay = Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES));
        let bus_id = 1 + prng.next_usize(bus_effects.len());
        let level = 0.15 + 0.35 * prng.next_f32();
        let tap = SendTap::PostFader;
        push_cmd(
            &mut r,
            GraphCommand::AddSend {
                track_id,
                bus_id,
                tap,
                level,
                delay,
            },
        )?;
        push_gain_ramps(
            &mut r,
            track_id,
            half_dur,
            0.45 + 0.4 * prng.next_f32(),
            0.45 + 0.4 * prng.next_f32(),
        )?;
    }
    let play = TransportState {
        is_playing: true,
        ..TransportState::default()
    };
    push_cmd(&mut r, GraphCommand::SetTransport(play))?;
    r.settle_graph();
    let diag = r.timeline_diagnostics();
    Ok((r, diag))
}

fn measure_buffer_size(
    cfg: &BenchConfig,
    block_frames: usize,
) -> Result<(String, TimelineRtDiagnosticsSnapshot), String> {
    let (mut renderer, diag) = build_graph(cfg)?;
    let target_frames = (cfg.duration_seconds * f64::from(cfg.sample_rate)).round() as usize;
    let total_blocks = target_frames.div_ceil(block_frames).max(1);
    let budget_ms = (block_frames as f64 / f64::from(cfg.sample_rate)) * 1000.0;
    let (mut left, mut right) = (vec![0.0f32; block_frames], vec![0.0f32; block_frames]);
    let mut block_ms = Vec::with_capacity(total_blocks);

    let wall_start = Instant::now();
    for _ in 0..total_blocks {
        left.fill(0.0);
        right.fill(0.0);
        let t0 = Instant::now();
        renderer
            .render_block_into(&mut left, &mut right)
            .map_err(|e| format!("render_block_into: {e}"))?;
        block_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let wall_clock_ms = wall_start.elapsed().as_secs_f64() * 1000.0;

    let mean_block_ms = block_ms.iter().sum::<f64>() / block_ms.len() as f64;
    let dropout_count = block_ms.iter().filter(|ms| **ms > budget_ms).count();
    block_ms.sort_by(f64::total_cmp);
    let max_block_ms = block_ms.last().copied().unwrap_or(0.0);
    let p95_idx = (block_ms.len() * 95)
        .div_ceil(100)
        .saturating_sub(1)
        .min(block_ms.len().saturating_sub(1));
    let p95_block_ms = block_ms.get(p95_idx).copied().unwrap_or(0.0);
    let audio_secs = (total_blocks * block_frames) as f64 / f64::from(cfg.sample_rate);
    let export_speed_ratio = audio_secs / (wall_clock_ms / 1000.0).max(1e-9);
    let peak_load_ratio = max_block_ms / budget_ms;
    let json = format!(
        "    {{ \"blockFrames\": {block_frames}, \"sampleRate\": {}, \"budgetMs\": {budget_ms:.6}, \"maxBlockMs\": {max_block_ms:.6}, \"p95BlockMs\": {p95_block_ms:.6}, \"meanBlockMs\": {mean_block_ms:.6}, \"peakLoadRatio\": {peak_load_ratio:.6}, \"dropoutCount\": {dropout_count}, \"totalBlocks\": {total_blocks}, \"wallClockMs\": {wall_clock_ms:.6}, \"exportSpeedRatio\": {export_speed_ratio:.6} }}",
        cfg.sample_rate
    );
    Ok((json, diag))
}

fn main() -> Result<(), String> {
    let cfg = parse_args()?;
    let mut entries = Vec::with_capacity(cfg.buffer_sizes.len());
    let mut diag = None;
    for &block_frames in &cfg.buffer_sizes {
        let (entry, snapshot) = measure_buffer_size(&cfg, block_frames)?;
        entries.push(entry);
        diag = Some(snapshot);
    }
    let diag = diag.ok_or_else(|| String::from("no buffer sizes measured"))?;
    let refused = usize::try_from(diag.capacity_refusals)
        .unwrap_or(cfg.tracks)
        .min(cfg.tracks);
    let admitted = cfg.tracks.saturating_sub(refused);
    println!(
        "{{\n  \"tracksRequested\": {}, \"admittedTracks\": {admitted}, \"refusedTracks\": {refused}, \"maxEngineTracks\": {MAX_TIMELINE_TRACKS}, \"engineCapacityExceeded\": {},\n  \"seed\": {}, \"sampleRate\": {}, \"durationSeconds\": {:.6},\n  \"diagnostics\": {{ \"capacityRefusals\": {}, \"unknownTargets\": {}, \"idCollisions\": {} }},\n  \"bufferSizes\": [\n{}\n  ]\n}}",
        cfg.tracks, refused > 0, cfg.seed, cfg.sample_rate, cfg.duration_seconds,
        diag.capacity_refusals, diag.unknown_targets, diag.id_collisions, entries.join(",\n")
    );
    Ok(())
}
