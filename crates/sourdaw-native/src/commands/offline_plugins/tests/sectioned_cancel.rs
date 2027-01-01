//! Cancellation and concurrency in a retained sectioned render: between
//! sections, inside a later section, while a pull is rendering, and the
//! cumulative progress they report.

use super::support::*;
use super::*;

/// A cancel that lands while the worker waits between two pulls wakes it with
/// no further pull, drops the session and admission, and releases the plugin
/// on the UI thread.
#[test]
fn a_cancel_between_sections_releases_the_section_and_its_plugin_without_another_pull() {
    let fx = InstalledFx::create("section-cancel-between");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("cancel-between");
    let frames = OFFLINE_SECTION_FRAMES + 1;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .session(&render_id)
            .is_some(),
        "the programme is not over after its first section"
    );

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(
            renders.holds_no_sessions_or_in_flight(),
            "the cancel retains no session or admission entry"
        );
        assert_eq!(
            renders.admitted_count(),
            0,
            "the cancel gives its slot back"
        );
    }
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

    let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect_err("the cancelled session answers no more sections");
    assert!(
        refusal.starts_with("offline-render-session-unknown"),
        "{refusal}"
    );
}

/// A second pull while the first is still rendering is refused as busy before
/// it reaches the worker; the first pull then answers the cancel and the
/// render gives its instance and slot back.
#[test]
fn a_second_pull_while_one_is_rendering_is_refused_as_busy() {
    let fx = InstalledFx::create("section-busy");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let render_id = sectioned_render_id("busy");
    let frames = OFFLINE_SECTION_FRAMES + 4_096;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");

    thread::scope(|scope| {
        let first_pull =
            scope.spawn(|| block_on_test(next_graph_offline_section(render_id.clone(), &state)));
        loop {
            let rendering = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight(&render_id)
                .is_some_and(|control| control.rendered_frames() > 0);
            if rendering {
                break;
            }
            assert!(
                !first_pull.is_finished(),
                "the first pull ended before it was observed rendering"
            );
            thread::yield_now();
        }

        let refusal = block_on_test(next_graph_offline_section(render_id.clone(), &state))
            .expect_err("a concurrent pull is refused");
        assert!(
            refusal.starts_with("offline-render-session-busy"),
            "{refusal}"
        );

        cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
        let refusal = first_pull
            .join()
            .expect("the pull returns")
            .expect_err("the cancelled pull answers no section");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    });

    wait_until_render_released(&state, &render_id);
    {
        let renders = state.offline_renders.lock().expect("renders");
        assert!(renders.session(&render_id).is_none());
        assert!(renders.in_flight(&render_id).is_none());
        assert!(renders.holds_no_sessions_or_in_flight());
        assert_eq!(renders.admitted_count(), 0);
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

/// Progress after two section pulls is the whole programme's rendered frames,
/// and a cancel that lands between sections keeps that cumulative figure.
#[test]
fn section_pulls_report_cumulative_progress_and_cancel_between_sections_keeps_it() {
    let ui = Arc::new(RecordingUiThread::start());
    let state = AppState::default();
    let seams = OfflinePluginSeams::production();
    let render_id = sectioned_render_id("cumulative-progress");
    let frames = OFFLINE_SECTION_FRAMES * 2 + 1;

    request_sectioned(
        batch(vec![]),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let control = state
        .offline_renders
        .lock()
        .expect("renders")
        .in_flight(&render_id)
        .expect("the session holds an admission control");

    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert_eq!(control.rendered_frames(), OFFLINE_SECTION_FRAMES);

    let second = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the second section arrives");
    assert_eq!(second.len(), OFFLINE_SECTION_FRAMES * 2 * 4);
    assert_eq!(
        control.rendered_frames(),
        OFFLINE_SECTION_FRAMES * 2,
        "the second pull reports the frames the first section already rendered"
    );

    cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
    wait_until_render_released(&state, &render_id);
    assert!(control.is_cancelled());
    assert_eq!(
        control.rendered_frames(),
        OFFLINE_SECTION_FRAMES * 2,
        "cancelling between sections keeps the cumulative progress"
    );
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.holds_no_sessions_or_in_flight());
    assert_eq!(renders.admitted_count(), 0);
}

/// A cancel inside a later section reports the whole programme's rendered
/// frames: the prior section's frames plus the blocks of this one already
/// rendered, not just this pull's local count.
#[test]
fn a_cancel_in_a_later_section_reports_cumulative_programme_frames() {
    let fx = InstalledFx::create("section-progress-cancel");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let render_id = sectioned_render_id("progress-cancel");
    let frames = OFFLINE_SECTION_FRAMES * 2 + 1;

    request_sectioned(
        batch(impulse_track(json!([fx_device()]))),
        frames as u32,
        OfflineRenderHead::EngineFrameZero,
        &render_id,
        &state,
        &ui,
        &seams,
    )
    .expect("the session begins");
    let first = block_on_test(next_graph_offline_section(render_id.clone(), &state))
        .expect("the first section arrives");
    assert_eq!(first.len(), OFFLINE_SECTION_FRAMES * 2 * 4);

    thread::scope(|scope| {
        let second_pull =
            scope.spawn(|| block_on_test(next_graph_offline_section(render_id.clone(), &state)));
        loop {
            let rendered = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight(&render_id)
                .is_some_and(|control| control.rendered_frames() > OFFLINE_SECTION_FRAMES);
            if rendered {
                break;
            }
            assert!(
                !second_pull.is_finished(),
                "the second pull ended before it was observed rendering"
            );
            thread::yield_now();
        }

        cancel_graph_offline(render_id.clone(), &state).expect("the cancel lands");
        let refusal = second_pull
            .join()
            .expect("the pull returns")
            .expect_err("the cancelled second section answers no section");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
        let reported = refusal
            .split_once(" was cancelled after ")
            .and_then(|(_, rest)| rest.split_once(" frames"))
            .and_then(|(frames, _)| frames.parse::<usize>().ok())
            .expect("the cancellation names the frames rendered");
        assert!(
            reported > OFFLINE_SECTION_FRAMES,
            "the later section reports the prior section's frames too, got {reported}"
        );
    });

    wait_until_render_released(&state, &render_id);
    let renders = state.offline_renders.lock().expect("renders");
    assert!(renders.holds_no_sessions_or_in_flight());
    assert_eq!(renders.admitted_count(), 0);
}
