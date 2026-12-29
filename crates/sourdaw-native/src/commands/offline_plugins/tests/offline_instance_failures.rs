//! Refusals by name: a live class that needs real time, a missed or failed
//! block, a start that refuses, and the cancelled text the renderer matches.

use super::support::*;
use super::*;

// ── (d) Refusals by name, with no output ────────────────────────────────

#[test]
fn a_clap_class_that_requires_real_time_refuses_the_render_by_name() {
    let fx = InstalledFx::create("hard-realtime");
    let state = AppState::default();
    attach(
        &state,
        live_runtime(&fx, Format::Clap, CLAP_HARD_REALTIME_PLUGIN_ID),
        fx.load_resolution(Format::Clap, CLAP_HARD_REALTIME_PLUGIN_ID),
        DeviceKind::Effect,
    );
    register_material(&state);
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a plugin that cannot render offline refuses the render");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("requires real-time rendering and cannot render offline"),
        "{refusal}"
    );
}

// ── (f) A block the offline instance was not served ─────────────────────

#[test]
fn an_offline_instance_that_misses_a_block_refuses_the_render_by_name() {
    let fx = InstalledFx::create("unserved");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    // Closing the lifecycle is what an unload does; the slot then passes
    // every block through dry.
    seams.after_build = Some(Box::new(|runtimes: &[Arc<SharedHostedPlugin>]| {
        runtimes.iter().for_each(|runtime| runtime.begin_unload())
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print with a dry hole in it is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("which would pass through dry"),
        "{refusal}"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
}

// ── A block the offline instance failed to process ─────────────────────

/// A class that answers one process call with a failure, mid-render: the
/// wrapper latches it and passes that block through unprocessed, so the print
/// is refused by name, and the instance is still released on the UI thread.
fn an_offline_instance_that_fails_a_block_refuses_the_render_by_name(format: Format) {
    let fx = InstalledFx::create(&format!("process-error-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &failing_class(format));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let frames_before_the_failure =
        (FAILING_PROCESS_CALL as usize + 1) * daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    assert!(
        FRAMES > frames_before_the_failure,
        "the render reaches the failing call"
    );

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print a plugin failed to process is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it failed to process a block of the render"),
        "{refusal}"
    );
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn an_offline_clap_instance_that_fails_a_block_refuses_the_render_by_name() {
    an_offline_instance_that_fails_a_block_refuses_the_render_by_name(Format::Clap);
}

#[test]
fn an_offline_vst3_instance_that_fails_a_block_refuses_the_render_by_name() {
    an_offline_instance_that_fails_a_block_refuses_the_render_by_name(Format::Vst3);
}

// ── An offline instance that never processes ───────────────────────────

/// A class that refuses to start processing has every block of the render
/// passed through untouched by its wrapper — the live path's behaviour, kept —
/// so the print is refused by name, and the instance is still released.
fn an_offline_instance_that_refuses_to_start_processing_refuses_the_render(format: Format) {
    let fx = InstalledFx::create(&format!("start-refused-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &start_refusing_class(format));
    let ui = Arc::new(RecordingUiThread::start());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a print a plugin never processed is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it refused to start processing"),
        "{refusal}"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused render still releases its instance"
    );
}

#[test]
fn an_offline_clap_instance_that_refuses_to_start_processing_refuses_the_render() {
    an_offline_instance_that_refuses_to_start_processing_refuses_the_render(Format::Clap);
}

#[test]
fn an_offline_vst3_instance_that_refuses_to_start_processing_refuses_the_render() {
    an_offline_instance_that_refuses_to_start_processing_refuses_the_render(Format::Vst3);
}

/// The renderer recognises a cancel by its `offline-render-cancelled` prefix
/// (`isNativeOfflineRenderCancelled.ts`), so the whole text is pinned, with
/// and without the caller's render id.
#[test]
fn a_cancelled_render_answers_in_the_text_the_renderer_matches() {
    assert_eq!(
        OfflineRenderError::Cancelled {
            render_id: Some("render-1".to_string()),
            frames: 512,
        }
        .to_string(),
        "offline-render-cancelled: render 'render-1' was cancelled after 512 frames; nothing was returned"
    );
    assert_eq!(
        OfflineRenderError::Cancelled {
            render_id: None,
            frames: 0,
        }
        .to_string(),
        "offline-render-cancelled: render was cancelled after 0 frames; nothing was returned"
    );
}
