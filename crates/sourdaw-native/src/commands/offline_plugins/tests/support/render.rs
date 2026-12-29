//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

pub(crate) const CAPTURE_CANCELLED_RENDER: &str = "render-capturing";

/// Live state reads by [`capture_then_cancel_the_render`]. A process static,
/// because the capture seam is a plain function; only one test reads it.
pub(crate) static CANCELLING_CAPTURES: AtomicUsize = AtomicUsize::new(0);

/// Read the live state, then cancel the render reading it.
pub(crate) fn capture_then_cancel_the_render(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    CANCELLING_CAPTURES.fetch_add(1, Ordering::SeqCst);
    let chunk = read_live_state(runtime, state, render_control)?;
    cancel_graph_offline(CAPTURE_CANCELLED_RENDER.to_string(), state).expect("the cancel lands");
    Ok(chunk)
}

pub(crate) fn fx_device() -> Value {
    json!({ "id": "d-fx", "name": "Harness Fx", "type": "plugin", "bypassed": false,
            "parameterValues": {}, "externalPluginId": "com.sourdaw.harness-fx",
            "externalInstanceId": INSTANCE })
}

pub(crate) fn strip(track_id: &str, devices: Value) -> Value {
    json!({ "kind": "create-track-strip", "trackId": track_id, "name": track_id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": devices, "honorMuted": true, "contributesAudio": true })
}

pub(crate) fn clip(track_id: &str, source: &str, start_frame: usize, frames: usize) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track_id, "source": { "sourceId": source },
        "startTime": start_frame as f64 / EXPORT_RATE, "sourceOffsetSeconds": 0,
        "durationSeconds": frames as f64 / EXPORT_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
}

pub(crate) fn batch(commands: Vec<Value>) -> Value {
    json!({ "schemaVersion": 1, "commands": commands })
}

pub(crate) fn impulse_track(devices: Value) -> Vec<Value> {
    vec![
        strip("t1", devices),
        clip("t1", "impulse", IMPULSE_FRAME, 4),
    ]
}

pub(crate) fn render<Ui: UiThread + 'static>(
    batch: Value,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames(batch, FRAMES as u32, state, ui, seams, render_id)
}

pub(crate) fn render_frames<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames_from(
        batch,
        frames,
        OfflineRenderHead::EngineFrameZero,
        state,
        ui,
        seams,
        render_id,
    )
}

pub(crate) fn decode_stereo_frames(bytes: &[u8]) -> (Vec<f32>, Vec<f32>) {
    let frames = bytes.len() / 8;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in bytes.as_chunks::<8>().0 {
        left.push(f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]));
        right.push(f32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]));
    }
    (left, right)
}

pub(crate) fn render_frames_from<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<Vec<f32>, String> {
    render_frames_stereo_from(batch, frames, head, state, ui, seams, render_id)
        .map(|(left, _)| left)
}

pub(crate) fn render_frames_stereo_from<Ui: UiThread + 'static>(
    batch: Value,
    frames: u32,
    head: OfflineRenderHead,
    state: &AppState,
    ui: &Arc<Ui>,
    seams: &OfflinePluginSeams,
    render_id: Option<&str>,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    block_on_test(render_graph_offline_with(
        batch,
        OfflineRenderRequest {
            frames,
            sample_rate: EXPORT_RATE,
            head,
        },
        render_id.map(str::to_string),
        Arc::clone(ui) as Arc<dyn UiThread>,
        state,
        seams,
    ))
    .map_err(|refusal| refusal.to_string())
    .map(|bytes| decode_stereo_frames(&bytes))
}

/// `g * (D[n - L] + 0.5 * D[n - L - E])`, with `g` read per frame.
pub(crate) fn through_the_effect(dry: &[f32], gain_at: impl Fn(usize) -> f32) -> Vec<f32> {
    (0..dry.len())
        .map(|frame| {
            let tap = |delay: usize| frame.checked_sub(delay).map_or(0.0, |at| dry[at]);
            gain_at(frame) * (tap(LATENCY_FRAMES) + 0.5 * tap(LATENCY_FRAMES + ECHO_FRAMES))
        })
        .collect()
}

pub(crate) fn assert_frames_equal(actual: &[f32], expected: &[f32]) {
    assert_eq!(actual.len(), expected.len());
    for (frame, (actual, expected)) in actual.iter().zip(expected).enumerate() {
        assert_eq!(actual, expected, "frame {frame}");
    }
}

// ── (d2) A hosted instrument ────────────────────────────────────────────

/// One scheduled note on the instrument's device, at an export-rate frame.
pub(crate) fn note(frame: usize, key: u8, velocity: u8, is_note_on: bool) -> Value {
    json!({ "time": frame as f64 / EXPORT_RATE, "note": key, "velocity": velocity,
            "channel": 0, "isNoteOn": is_note_on })
}

pub(crate) fn schedule_notes(notes: Vec<Value>) -> Value {
    json!({ "kind": "schedule-midi", "trackId": "t1", "deviceId": "d-fx",
            "probabilitySeed": 0, "notes": notes })
}

/// Three held notes, none sharing a velocity: one starting and ending inside
/// a block, one inside another, and one on block edges (blocks are 512 frames).
/// Each is `(on, off, key, velocity)`.
pub(crate) const HELD_NOTES: [(usize, usize, u8, u8); 3] = [
    (700, 1_300, 60, 127),
    (1_800, 2_000, 64, 64),
    (2_560, 3_072, 67, 32),
];

pub(crate) fn held_note_commands() -> Vec<Value> {
    let notes = HELD_NOTES
        .iter()
        .flat_map(|(on, off, key, velocity)| {
            [
                note(*on, *key, *velocity, true),
                note(*off, *key, *velocity, false),
            ]
        })
        .collect();
    vec![strip("t1", json!([fx_device()])), schedule_notes(notes)]
}

/// What the instrument class writes for a velocity at `LIVE_GAIN`: the
/// velocity as the format's wrapper normalises it, times the gain.
pub(crate) fn instrument_level(format: Format, velocity: u8) -> f32 {
    let normalised = match format {
        Format::Clap => (f64::from(velocity) / 127.0) as f32,
        Format::Vst3 => f32::from(velocity) / 127.0,
    };
    LIVE_GAIN as f32 * normalised
}

/// The print the held notes owe: each note's level from its note-on's frame up
/// to, not including, its note-off's frame, and silence elsewhere.
pub(crate) fn the_held_notes_printed(format: Format) -> Vec<f32> {
    let mut expected = vec![0.0f32; FRAMES];
    for (on, off, _, velocity) in HELD_NOTES {
        expected[on..off].fill(instrument_level(format, velocity));
    }
    expected
}
