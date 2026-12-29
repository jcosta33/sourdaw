//! Retained sectioned session lifecycle: cleanup after a finished or failed
//! section, id and begin fences, idle quit, the sectioned admission ceiling and
//! fixed retained memory.

use super::support::*;
use super::*;

/// A sectioned render that reaches its last frame leaves every instance in the
/// processing state on the worker that processed it, then releases the
/// instance on the UI thread and gives the admission slot back.
fn a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-finish-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("finish");
    const FRAMES: u32 = 4_096;

    let print = render_sectioned_frames_from(
        batch(impulse_track(json!([fx_device()]))),
        FRAMES,
        OfflineRenderHead::EngineFrameZero,
        &state,
        &ui,
        &seams,
        &render_id,
    )
    .expect("the sectioned print finishes");

    assert_eq!(print.len(), FRAMES as usize);
    wait_until_render_released(&state, &render_id);
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "one construction and one release, both on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_sectioned_clap_render_that_finishes_releases_its_instance_on_the_ui_thread() {
    a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_render_that_finishes_releases_its_instance_on_the_ui_thread() {
    a_sectioned_render_that_finishes_releases_its_instance_on_the_ui_thread_in(Format::Vst3);
}

/// A block the hosted instance fails makes the section pull refuse by device
/// and plugin name, drops the session and admission, and releases the
/// instance on the UI thread.
fn a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(format: Format) {
    let fx = InstalledFx::create(&format!("section-process-error-{format:?}"));
    let (state, _live) = state_with_live_class(&fx, format, &failing_class(format));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("failed-block");

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect_err("the failed block refuses the section");
    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("it failed to process a block of the render"),
        "{refusal}"
    );

    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the error path retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the error path gives its slot back"
        );
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the refused section still releases its instance"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

#[test]
fn a_sectioned_clap_render_whose_instance_fails_a_block_refuses_by_name() {
    a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(Format::Clap);
}

#[test]
fn a_sectioned_vst3_render_whose_instance_fails_a_block_refuses_by_name() {
    a_sectioned_render_whose_instance_fails_a_block_refuses_by_name_in(Format::Vst3);
}

/// The id of an idle sectioned render is still in use until its worker has
/// released it; a cancel frees the id for a later render.
#[test]
fn a_second_begin_under_a_live_section_id_is_refused_until_the_first_releases() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("duplicate");
    let batch_json = batch(vec![]);

    request_sectioned(
        batch_json.clone(),
        1_024,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the first session begins");

    let refusal = request_sectioned(
        batch_json,
        1_024,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the id is still in use");
    assert!(refusal.starts_with("offline-render-id-in-use"), "{refusal}");

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}

/// A cancel that lands after the batch mapped ends the begin before any
/// plugin is constructed, and nothing of the session survives it.
#[test]
fn a_cancel_after_mapping_ends_the_section_begin_before_building_its_plugin() {
    let fx = InstalledFx::create("section-cancel-mapping");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let render_id = sectioned_render_id("cancel-mapping");
    let mut seams = fx.seams();
    let cancelling = render_id.clone();
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        cancel_graph_offline(cancelling.clone(), state).expect("the cancel lands");
    }));

    let refusal = request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the cancelled begin answers no session");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        0,
        "no plugin is constructed after the cancel"
    );
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.session(&render_id).is_none());
    assert!(renders.in_flight(&render_id).is_none());
}

/// A cancel that lands after the begin's last pre-session check, and so
/// immediately before the session is registered, must not leave an unspawned-
/// but-registered idle worker: the registration and the decision are one
/// critical section, and the begin answers cancelled with nothing retained.
#[test]
fn a_cancel_at_session_registration_removes_the_session_without_spawning_a_worker() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let render_id = sectioned_render_id("cancel-registration");
    let mut seams = OfflinePluginSeams::production();
    let cancelling = render_id.clone();
    seams.after_settle = Some(Box::new(move |state: &AppState| {
        cancel_graph_offline(cancelling.clone(), state).expect("the cancel lands");
    }));

    let refusal = request_sectioned(
        batch(vec![]),
        4_096,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect_err("the cancelled begin answers no session");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.session(&render_id).is_none());
    assert!(renders.in_flight(&render_id).is_none());
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}

/// Quit's first step cancels an idle sectioned render and waits for its
/// worker to drop its renderer and release its plugin, with no pull pending.
#[test]
fn quit_cancels_an_idle_sectioned_render_and_waits_for_its_plugin_to_release() {
    let fx = InstalledFx::create("section-quit");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("quit");

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        (OFFLINE_SECTION_FRAMES + 1) as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    let left_running = crate::shutdown::stop_offline_renders(&state, ui.as_ref(), &mut |poll| {
        thread::sleep(poll);
        poll
    });
    assert_eq!(left_running, 0, "the idle session gave its slot back");

    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "quit retains no session or admission entry"
        );
        assert_eq!(renders.admitted_count(), 0, "quit gives the slot back");
    }
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(ui.tasks_run(), 2);
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A session past the one-shot reply ceiling begins under the sectioned path;
/// the frame count it carries is not refused before its first section.
#[test]
fn a_sectioned_session_admits_a_programme_past_the_one_shot_ceiling() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("over-one-shot");
    let frames = u32::try_from(MAX_OFFLINE_RENDER_FRAMES + 1).expect("the one-shot ceiling fits");

    request_sectioned(
        batch(vec![]),
        frames,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the sectioned session has no one-shot frame limit");

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
}

/// The session's retained render memory is the fixed planar section pair and
/// one section's reply, independent of how long the programme is.
#[test]
fn a_sectioned_session_retains_one_fixed_section_however_long_the_programme() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let short_id = sectioned_render_id("memory-short");
    let long_id = sectioned_render_id("memory-long");
    let short_frames = OFFLINE_SECTION_FRAMES + 1;
    let long_frames = OFFLINE_SECTION_FRAMES * 4 + 1;

    for (render_id, frames) in [(&short_id, short_frames), (&long_id, long_frames)] {
        request_sectioned(
            batch(vec![]),
            frames as u32,
            OfflineRenderHead::EngineFrameZero,
            render_id,
            &state,
            &ui,
            &seams,
        )
        .expect("the session begins");
        let section = block_on_test(next_graph_offline_section(render_id.clone(), &state))
            .expect("the first section arrives");
        assert_eq!(section.len(), OFFLINE_SECTION_FRAMES * 2 * 4);

        let handle = state
            .offline_renders
            .lock()
            .expect("renders")
            .session(render_id)
            .expect("the session is still alive");
        let (reply, report) = mpsc::sync_channel(1);
        handle
            .request_retained_memory(reply)
            .expect("the worker takes the report request");
        let report = report
            .recv_timeout(Duration::from_secs(10))
            .expect("the worker answers its retained memory");

        assert_eq!(report.section_planar_frames, OFFLINE_SECTION_FRAMES);
        assert_eq!(
            report.section_planar_bytes,
            OFFLINE_SECTION_FRAMES * 2 * std::mem::size_of::<f32>()
        );
        assert_eq!(
            report.last_reply_capacity_bytes,
            OFFLINE_SECTION_FRAMES * 2 * std::mem::size_of::<f32>()
        );
        assert_eq!(report.programme_frames, frames);
        assert!(
            report.section_planar_bytes < frames * 2 * std::mem::size_of::<f32>(),
            "the fixed section is smaller than a whole-programme planar pair"
        );
    }

    cancel_graph_offline(short_id.clone(), &state).expect("the short cancel lands");
    cancel_graph_offline(long_id.clone(), &state).expect("the long cancel lands");
    wait_until_render_released(&state, &short_id);
    wait_until_render_released(&state, &long_id);
    assert_eq!(ui.tasks_run(), 0, "an empty batch builds no instance");
}
