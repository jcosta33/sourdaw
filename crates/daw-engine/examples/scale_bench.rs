use daw_engine::audio_thread::MAX_CALLBACK_FRAMES;
use daw_engine::midi::note_store::{MidiNoteStore, TimedMidiNote};
use daw_engine::midi_fx::PROBABILITY_CUTOFF_RANGE;
use daw_engine::offline::{OfflineCommandError, OfflineRenderer};
use daw_engine::pdc::{CompensationDelay, MAX_COMPENSATION_FRAMES};
use daw_engine::plugin_slot::{MidiChannelMessage, MidiNoteEvent, TransportState};
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore, StockModulationKind};
use daw_engine::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, ChainEntry, ClipPlacement, ClipPlayback,
    DeviceKind, RampShape, SendTap, TimelineBus, TimelineClip, TimelineTrack, MAX_TIMELINE_TRACKS,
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

struct BufferBenchResult {
    block_frames: usize,
    sample_rate: u32,
    budget_ms: f64,
    max_block_ms: f64,
    p95_block_ms: f64,
    mean_block_ms: f64,
    peak_load_ratio: f64,
    dropout_count: usize,
    total_blocks: usize,
    wall_clock_ms: f64,
    export_speed_ratio: f64,
}

struct GraphBuildSummary {
    admitted_tracks: usize,
    refused_tracks: usize,
    capacity_refusals: u64,
    unknown_targets: u64,
    id_collisions: u64,
}

struct Mulberry32 {
    state: u32,
}

impl Mulberry32 {
    const fn new(seed: u32) -> Self {
        Self { state: seed }
    }

    fn next_u32(&mut self) -> u32 {
        self.state = self.state.wrapping_add(0x6D2B_79F5);
        let mut mixed = (self.state ^ (self.state >> 15)).wrapping_mul(1 | self.state);
        mixed = mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(61 | mixed)) ^ mixed;
        mixed ^ (mixed >> 14)
    }

    fn next_f32(&mut self) -> f32 {
        (f64::from(self.next_u32()) / 4_294_967_296.0) as f32
    }

    fn next_usize(&mut self, max_exclusive: usize) -> usize {
        if max_exclusive <= 1 {
            return 0;
        }
        ((u64::from(self.next_u32()) * max_exclusive as u64) >> 32) as usize
    }
}

fn parse_buffer_sizes(csv: &str) -> Result<Vec<usize>, String> {
    let mut parsed = Vec::new();
    for part in csv.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let size = part.parse::<usize>().map_err(|e| format!("invalid buffer size '{part}': {e}"))?;
        if size == 0 || size > MAX_CALLBACK_FRAMES {
            return Err(format!("buffer size {size} must be in 1..={MAX_CALLBACK_FRAMES}"));
        }
        parsed.push(size);
    }
    if parsed.is_empty() {
        return Err(String::from("--buffer-sizes must not be empty"));
    }
    Ok(parsed)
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
        let val = args.get(idx + 1).ok_or_else(|| format!("missing value for {flag}"))?;
        match flag {
            "--tracks" => cfg.tracks = val.parse().map_err(|e| format!("invalid --tracks: {e}"))?,
            "--seed" => cfg.seed = val.parse().map_err(|e| format!("invalid --seed: {e}"))?,
            "--buffer-sizes" => cfg.buffer_sizes = parse_buffer_sizes(val)?,
            "--duration-seconds" => cfg.duration_seconds = val.parse().map_err(|e| format!("invalid --duration-seconds: {e}"))?,
            "--sample-rate" => cfg.sample_rate = val.parse().map_err(|e| format!("invalid --sample-rate: {e}"))?,
            other => return Err(format!("unknown argument '{other}'")),
        }
        idx += 2;
    }
    if cfg.tracks == 0 || !cfg.duration_seconds.is_finite() || cfg.duration_seconds <= 0.0 || cfg.sample_rate < 8_000 {
        return Err(String::from("invalid tracks, duration-seconds, or sample-rate"));
    }
    Ok(cfg)
}

fn push_cmd(renderer: &mut OfflineRenderer, cmd: GraphCommand) -> Result<(), String> {
    renderer.push(cmd).map_err(|e| format!("failed to push graph command: {e}"))
}

fn push_fx(renderer: &mut OfflineRenderer, cmd: GraphCommand) -> Result<bool, String> {
    match renderer.push(cmd) {
        Ok(()) => Ok(true),
        Err(OfflineCommandError::EffectTableFull) => Ok(false),
        Err(e) => Err(format!("failed to push effect command: {e}")),
    }
}

fn make_waveform(sample_rate: u32, frames: usize, freq_hz: f32) -> (Arc<[f32]>, Arc<[f32]>) {
    let sr = sample_rate as f32;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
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
            channel: 0,
            is_note_on,
            frame_offset: 0,
            probability_cutoff: PROBABILITY_CUTOFF_RANGE,
            project_probability_seed: 0,
            clip_id_hash: 0,
            event_id_hash: 0,
            absolute_occurrence_index: 0,
            articulation_id: None,
            voice_id: None,
            message: MidiChannelMessage::Note,
        },
    }
}

fn build_graph(cfg: &BenchConfig) -> Result<(OfflineRenderer, GraphBuildSummary), String> {
    let sr = cfg.sample_rate as f32;
    let total_frames = (cfg.duration_seconds * f64::from(cfg.sample_rate)).round() as usize;
    let mut renderer = OfflineRenderer::new(sr, cfg.tracks.saturating_mul(14).saturating_add(32));
    let mut prng = Mulberry32::new(cfg.seed);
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
    let mut next_effect_id = 1usize;
    for (idx, fx_type) in bus_effects.iter().enumerate() {
        let bus_id = idx + 1;
        push_cmd(&mut renderer, GraphCommand::AddBus(TimelineBus::new(bus_id)))?;
        let effect_id = next_effect_id;
        next_effect_id += 1;
        let body = PluginCore::builtin(*fx_type, sr).map_err(|e| format!("bus init: {e:?}"))?;
        if push_fx(&mut renderer, GraphCommand::AddDetachedEffect(effect_id, body, None))? {
            let entry = ChainEntry { effect_id, kind: DeviceKind::Effect };
            push_cmd(&mut renderer, GraphCommand::InsertBusDevice { bus_id, entry, index: 0, hold: None })?;
        }
    }

    let audio_pool = [
        make_waveform(cfg.sample_rate, total_frames.max(4096), 110.0),
        make_waveform(cfg.sample_rate, total_frames.max(4096), 220.0),
        make_waveform(cfg.sample_rate, total_frames.max(4096), 330.0),
    ];
    let mut next_clip_id = 1usize;

    for track_idx in 0..cfg.tracks {
        let track_id = track_idx + 1;
        push_cmd(&mut renderer, GraphCommand::AddTrack(TimelineTrack::new(track_id)))?;
        let mut chain_index = 0usize;

        if track_idx % 2 == 1 {
            let inst_type = if (track_idx / 2) % 2 == 0 { BuiltinEffectType::Fermenter } else { BuiltinEffectType::GrandBoule };
            let inst_id = next_effect_id;
            next_effect_id += 1;
            let body = PluginCore::builtin(inst_type, sr).map_err(|e| format!("inst init: {e:?}"))?;
            if push_fx(&mut renderer, GraphCommand::AddDetachedEffect(inst_id, body, Some(MidiNoteStore::new())))? {
                let entry = ChainEntry { effect_id: inst_id, kind: DeviceKind::Generator };
                push_cmd(&mut renderer, GraphCommand::InsertTrackDevice { track_id, entry, index: chain_index, hold: entry.input_hold() })?;
                chain_index += 1;
                let step = (total_frames / 4).max(1) as u64;
                let mut notes = Vec::with_capacity(8);
                for note_idx in 0..4u64 {
                    let start = note_idx * step;
                    let end = (start + step / 2).min(total_frames as u64).max(start + 1);
                    let pitch = 48 + (prng.next_usize(24) as u8);
                    notes.push(timed_note(start, pitch, 96, true));
                    notes.push(timed_note(end, pitch, 0, false));
                }
                notes.sort_by_key(|item| item.at_frame);
                push_cmd(&mut renderer, GraphCommand::ScheduleMidiNotes { plugin_id: inst_id, notes: notes.into_boxed_slice() })?;
            }
        } else {
            let (left_buf, right_buf) = &audio_pool[prng.next_usize(audio_pool.len())];
            let clip_len = (total_frames / 2).max(1);
            for slot in 0..2usize {
                let clip_id = next_clip_id;
                next_clip_id += 1;
                let placement = ClipPlacement { start_frame: (slot * clip_len) as u64, source_offset_frames: 0, length_frames: clip_len as u64 };
                let clip = TimelineClip::new(clip_id, Arc::clone(left_buf), Arc::clone(right_buf), placement, ClipPlayback::at_gain(0.55 + 0.3 * prng.next_f32()));
                push_cmd(&mut renderer, GraphCommand::AddClip(track_id, clip))?;
            }
        }

        for _ in 0..2 {
            let fx_type = effects[prng.next_usize(effects.len())];
            let fx_id = next_effect_id;
            next_effect_id += 1;
            let body = PluginCore::builtin(fx_type, sr).map_err(|e| format!("fx init: {e:?}"))?;
            if push_fx(&mut renderer, GraphCommand::AddDetachedEffect(fx_id, body, None))? {
                let entry = ChainEntry { effect_id: fx_id, kind: DeviceKind::Effect };
                push_cmd(&mut renderer, GraphCommand::InsertTrackDevice { track_id, entry, index: chain_index, hold: None })?;
                chain_index += 1;
            }
        }

        push_cmd(&mut renderer, GraphCommand::AddSend {
            track_id,
            bus_id: 1 + prng.next_usize(bus_effects.len()),
            tap: SendTap::PostFader,
            level: 0.15 + 0.35 * prng.next_f32(),
            delay: Box::new(CompensationDelay::new(MAX_COMPENSATION_FRAMES)),
        })?;
        let gain_a = 0.45 + 0.4 * prng.next_f32();
        let gain_b = 0.45 + 0.4 * prng.next_f32();
        push_cmd(&mut renderer, GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(track_id),
            write: AutomationWrite::Replace(AutomationEvent { at_frame: 0, duration_frames: (total_frames / 2).max(1) as u32, value: gain_a, shape: RampShape::Linear }),
        })?;
        push_cmd(&mut renderer, GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(track_id),
            write: AutomationWrite::Append(AutomationEvent { at_frame: (total_frames / 2) as u64, duration_frames: (total_frames / 2).max(1) as u32, value: gain_b, shape: RampShape::Linear }),
        })?;
    }

    push_cmd(&mut renderer, GraphCommand::SetTransport(TransportState { is_playing: true, ..TransportState::default() }))?;
    renderer.settle_graph();
    let diag = renderer.timeline_diagnostics();
    let refused = usize::try_from(diag.capacity_refusals).unwrap_or(cfg.tracks).min(cfg.tracks);
    Ok((
        renderer,
        GraphBuildSummary {
            admitted_tracks: cfg.tracks.saturating_sub(refused),
            refused_tracks: refused,
            capacity_refusals: diag.capacity_refusals,
            unknown_targets: diag.unknown_targets,
            id_collisions: diag.id_collisions,
        },
    ))
}

fn measure_buffer_size(cfg: &BenchConfig, block_frames: usize) -> Result<(BufferBenchResult, GraphBuildSummary), String> {
    let (mut renderer, summary) = build_graph(cfg)?;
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
        renderer.render_block_into(&mut left, &mut right).map_err(|e| format!("render_block_into: {e}"))?;
        block_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    let wall_clock_ms = wall_start.elapsed().as_secs_f64() * 1000.0;

    let mut sorted = block_ms.clone();
    sorted.sort_by(f64::total_cmp);
    let max_block_ms = sorted.last().copied().unwrap_or(0.0);
    let p95_idx = (sorted.len() * 95).div_ceil(100).saturating_sub(1).min(sorted.len().saturating_sub(1));
    let p95_block_ms = sorted.get(p95_idx).copied().unwrap_or(0.0);
    let mean_block_ms = block_ms.iter().sum::<f64>() / block_ms.len() as f64;
    let dropout_count = block_ms.iter().filter(|ms| **ms > budget_ms).count();
    let audio_secs = (total_blocks * block_frames) as f64 / f64::from(cfg.sample_rate);
    let export_speed_ratio = audio_secs / (wall_clock_ms / 1000.0).max(1e-9);

    Ok((
        BufferBenchResult {
            block_frames,
            sample_rate: cfg.sample_rate,
            budget_ms,
            max_block_ms,
            p95_block_ms,
            mean_block_ms,
            peak_load_ratio: max_block_ms / budget_ms,
            dropout_count,
            total_blocks,
            wall_clock_ms,
            export_speed_ratio,
        },
        summary,
    ))
}

fn print_json(cfg: &BenchConfig, summary: &GraphBuildSummary, results: &[BufferBenchResult]) {
    println!("{{");
    println!("  \"tracksRequested\": {}, \"admittedTracks\": {}, \"refusedTracks\": {}, \"maxEngineTracks\": {}, \"engineCapacityExceeded\": {},",
        cfg.tracks, summary.admitted_tracks, summary.refused_tracks, MAX_TIMELINE_TRACKS, summary.refused_tracks > 0);
    println!("  \"seed\": {}, \"sampleRate\": {}, \"durationSeconds\": {:.6},", cfg.seed, cfg.sample_rate, cfg.duration_seconds);
    println!("  \"diagnostics\": {{ \"capacityRefusals\": {}, \"unknownTargets\": {}, \"idCollisions\": {} }},",
        summary.capacity_refusals, summary.unknown_targets, summary.id_collisions);
    println!("  \"bufferSizes\": [");
    for (idx, item) in results.iter().enumerate() {
        let comma = if idx + 1 < results.len() { "," } else { "" };
        println!("    {{ \"blockFrames\": {}, \"sampleRate\": {}, \"budgetMs\": {:.6}, \"maxBlockMs\": {:.6}, \"p95BlockMs\": {:.6}, \"meanBlockMs\": {:.6}, \"peakLoadRatio\": {:.6}, \"dropoutCount\": {}, \"totalBlocks\": {}, \"wallClockMs\": {:.6}, \"exportSpeedRatio\": {:.6} }}{comma}",
            item.block_frames, item.sample_rate, item.budget_ms, item.max_block_ms, item.p95_block_ms,
            item.mean_block_ms, item.peak_load_ratio, item.dropout_count, item.total_blocks,
            item.wall_clock_ms, item.export_speed_ratio);
    }
    println!("  ]\n}}");
}

fn run() -> Result<(), String> {
    let cfg = parse_args()?;
    let mut results = Vec::with_capacity(cfg.buffer_sizes.len());
    let mut summary = None;
    for &block_frames in &cfg.buffer_sizes {
        let (result, build_summary) = measure_buffer_size(&cfg, block_frames)?;
        results.push(result);
        summary = Some(build_summary);
    }
    let summary = summary.ok_or_else(|| String::from("no buffer sizes measured"))?;
    print_json(&cfg, &summary, &results);
    Ok(())
}

fn main() {
    if let Err(err) = run() {
        eprintln!("scale_bench error: {err}");
        std::process::exit(1);
    }
}
