//! Cancellation across the build/restore/render lifecycle, pending-cancel
//! records, render-id bounds, quit and UI-thread release.

use super::support::*;
use super::*;

// ── (e) Cancellation ────────────────────────────────────────────────────

fn a_cancel_mid_render_stops_the_render_of(format: Format) {
    let fx = InstalledFx::create(&format!("cancel-{format:?}"));
    let (state, _live) = state_with_live_fx(&fx, format);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));
    let long_render = |state: &AppState| {
        block_on_test(render_graph_offline_with(
            batch(impulse_track(json!([fx_device()]))),
            OfflineRenderRequest {
                frames: LONG_RENDER_FRAMES,
                sample_rate: EXPORT_RATE,
                head: OfflineRenderHead::EngineFrameZero,
            },
            Some("render-1".to_string()),
            Arc::clone(&ui) as Arc<dyn UiThread>,
            state,
            &seams,
        ))
        .map_err(|refusal| refusal.to_string())
    };

    let outcome = thread::scope(|scope| {
        let rendering = scope.spawn(|| long_render(&state));
        // The observable: the render is registered and has rendered a block.
        loop {
            let started = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("render-1")
                .is_some_and(|control| control.rendered_frames() > 0);
            if started {
                break;
            }
            assert!(
                !rendering.is_finished(),
                "the render ended before it was cancelled"
            );
            thread::yield_now();
        }
        cancel_graph_offline("render-1".to_string(), &state).expect("the cancel lands");
        rendering.join().expect("the render thread returns")
    });

    let refusal = outcome.expect_err("a cancelled render returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
    assert_eq!(
        ui.tasks_run(),
        2,
        "the construction and the release ran on the UI thread"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
    assert!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .in_flight("render-1")
            .is_none(),
        "a finished render leaves the registry"
    );
}

const UNACTIVATED_RENDER: &str = "render-unactivated";

/// The state the construct seam below cancels the render through. A process
/// static, because the construct seam is a plain function.
static CANCELLING_CONSTRUCTION: Mutex<Option<Arc<AppState>>> = Mutex::new(None);

/// Cancel the render, then hand back a runtime whose activation failed.
fn cancel_then_construct_an_unactivated_runtime(
    _backend: crate::commands::plugins::HostBackend,
    _path: &str,
    _descriptor_id: &str,
    _sample_rate: f64,
    _mode: ProcessMode,
) -> Result<HostedRuntime, daw_plugin_host::PluginError> {
    let state = CANCELLING_CONSTRUCTION
        .lock()
        .expect("state")
        .take()
        .expect("the test names the state to cancel through");
    cancel_graph_offline(UNACTIVATED_RENDER.to_string(), &state).expect("the cancel lands");
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("unactivated", Vec::new(), false);
    wrapper.deactivate_engine_owned_command_fixture();
    Ok(wrapper.into())
}

/// A construction that finishes after the cancel, with a runtime that would
/// refuse the render as a failed activation, ends the render as cancelled:
/// a cancel is never reported as a plugin's failure.
#[test]
fn a_cancel_during_construction_wins_over_the_activation_refusal() {
    let fx = InstalledFx::create("cancel-then-unactivated");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let state = Arc::new(state);
    *CANCELLING_CONSTRUCTION.lock().expect("state") = Some(Arc::clone(&state));
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.construct = cancel_then_construct_an_unactivated_runtime;

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        Some(UNACTIVATED_RENDER),
    )
    .expect_err("a render cancelled during its construction returns no print");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
}

/// A cancel that lands while the live states are read stops the reads there:
/// no further live state is read, every live runtime the render took is given
/// back, and nothing is constructed.
#[test]
fn a_cancel_during_the_live_state_capture_reads_no_further_state_and_returns_every_runtime() {
    let fx = InstalledFx::create("cancel-while-capturing");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let second_fx_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    CANCELLING_CAPTURES.store(0, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.capture_state = capture_then_cancel_the_render;

    let refusal = render(
        batch(impulse_track(json!([fx_device(), second_fx_device]))),
        &state,
        &ui,
        &seams,
        Some(CAPTURE_CANCELLED_RENDER),
    )
    .expect_err("a render cancelled while capturing returns no print");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        CANCELLING_CAPTURES.load(Ordering::SeqCst),
        1,
        "the second instance's live state was not read"
    );
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
    let engine_plugins = state.engine_plugins.lock().expect("engine plugins");
    assert_eq!(
        Arc::strong_count(&engine_plugins[INSTANCE].runtime),
        2,
        "the first runtime is held by its record and this test alone"
    );
    assert!(Arc::ptr_eq(&engine_plugins[INSTANCE].runtime, &live));
    assert_eq!(
        Arc::strong_count(&engine_plugins[SECOND_INSTANCE].runtime),
        1,
        "the second runtime is held by its record alone"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A cancel that lands once the final instance is constructed, before its
/// state is restored, refuses the build there: the restore does not run, so
/// the build never reaches the look every restored instance gets.
#[test]
fn a_cancel_before_the_final_instances_restore_refuses_the_build_without_restoring_it() {
    let fx = InstalledFx::create("cancel-before-final-restore");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let restore_handshake = Mutex::new((restoring, restore_released));
    let restored_builds = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&restored_builds);
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let (restoring, restore_released) = &*restore_handshake.lock().expect("handshake");
        restoring.send(()).expect("the test is watching the build");
        restore_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the restore");
    }));
    seams.after_build = Some(Box::new(move |_: &[Arc<SharedHostedPlugin>]| {
        counted.fetch_add(1, Ordering::SeqCst);
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-final-restore"),
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its only instance");
        cancel_graph_offline("render-final-restore".to_string(), &state).expect("the cancel lands");
        release_restore.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal =
        outcome.expect_err("a render cancelled before its final restore returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        restored_builds.load(Ordering::SeqCst),
        0,
        "the build stopped before restoring its final instance"
    );
    assert_eq!(
        ui.tasks_run(),
        2,
        "the instance's construction and release ran"
    );
}

#[test]
fn a_cancel_that_arrives_before_its_render_still_cancels_it_and_builds_nothing() {
    let fx = InstalledFx::create("cancel-early");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());

    cancel_graph_offline("render-early".to_string(), &state).expect("an early cancel is kept");
    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        Some("render-early"),
    )
    .expect_err("the render was cancelled before it began");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        0,
        "no instance is built for a cancelled render"
    );
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0
    );
}

#[test]
fn the_pending_cancel_record_is_bounded_and_forgets_the_oldest() {
    let mut renders = OfflineRenders::default();
    for index in 0..=PENDING_CANCEL_LIMIT {
        renders.cancel(&format!("never-started-{index}"));
    }
    assert_eq!(renders.pending_cancel_count(), PENDING_CANCEL_LIMIT);

    let oldest = renders.begin("never-started-0").expect("the id is free");
    let newest = renders
        .begin(&format!("never-started-{PENDING_CANCEL_LIMIT}"))
        .expect("the id is free");
    assert!(!oldest.is_cancelled(), "the oldest cancel was forgotten");
    assert!(newest.is_cancelled(), "a remembered cancel still lands");
    renders.cancel("never-started-0");
    assert!(
        oldest.is_cancelled(),
        "an in-flight render is cancelled directly"
    );
    assert!(
        renders.begin("never-started-0").is_err(),
        "an id in flight is refused"
    );
}

#[test]
fn a_cancel_after_its_render_finished_does_not_cancel_the_next_render_under_its_id() {
    let fx = InstalledFx::create("cancel-late");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let print = || {
        render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("r"),
        )
    };

    print().expect("the first render under the id prints");
    cancel_graph_offline("r".to_string(), &state).expect("a late cancel is answered");
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0,
        "a cancel for a finished render is dropped, not queued"
    );
    print().expect("the id's next render is not cancelled by the late cancel");
}

#[test]
fn a_cancel_for_a_finished_id_still_cancels_once_a_render_begins_under_it_again() {
    let mut renders = OfflineRenders::default();
    renders.begin("r").expect("the id is free");
    renders.finish("r");
    let again = renders.begin("r").expect("a finished id is free");
    renders.finish("r");

    renders.cancel("r");
    assert_eq!(renders.pending_cancel_count(), 0, "the id just finished");
    let rebegun = renders.begin("r").expect("a finished id is free");
    renders.cancel("r");
    assert!(
        rebegun.is_cancelled(),
        "a render under a reused id is cancellable"
    );
    assert!(!again.is_cancelled());
    renders.finish("r");

    for index in 0..=FINISHED_RENDER_LIMIT {
        renders
            .begin(&format!("finished-{index}"))
            .expect("the id is free");
        renders.finish(&format!("finished-{index}"));
    }
    renders.cancel("finished-0");
    assert_eq!(
        renders.pending_cancel_count(),
        1,
        "the finished record is bounded: the oldest id is forgotten, and its cancel is kept"
    );
}

#[test]
fn a_render_id_is_bounded_on_the_render_and_the_cancel_alike() {
    let fx = InstalledFx::create("render-id-bound");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();
    let at_the_limit = "r".repeat(RENDER_ID_MAX_BYTES);
    let one_over = "r".repeat(RENDER_ID_MAX_BYTES + 1);
    let built_in_only = || batch(impulse_track(json!([])));

    render(built_in_only(), &state, &ui, &seams, Some(&at_the_limit))
        .expect("an id at the limit renders");
    cancel_graph_offline(at_the_limit, &state).expect("an id at the limit is cancellable");

    for (id, reason) in [
        (
            one_over.as_str(),
            "must be at most 128 bytes; this one is 129",
        ),
        ("", "must not be empty"),
    ] {
        let refusal = render(built_in_only(), &state, &ui, &seams, Some(id))
            .expect_err("the render refuses the id");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_ID_INVALID) && refusal.contains(reason),
            "{refusal}"
        );
        let refusal =
            cancel_graph_offline(id.to_string(), &state).expect_err("the cancel refuses the id");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_ID_INVALID) && refusal.contains(reason),
            "{refusal}"
        );
    }
    assert_eq!(
        state
            .offline_renders
            .lock()
            .expect("renders")
            .pending_cancel_count(),
        0,
        "a refused cancel is not queued"
    );
}

/// Quit's first step cancels a hosted-effect render mid-flight, whatever its
/// caller named it, and returns once the render has released its offline
/// instance on the UI thread — well inside the stop budget.
#[test]
fn the_quit_step_cancels_an_offline_render_in_flight_and_returns_within_its_budget() {
    let fx = InstalledFx::create("quit-cancel");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    let watch = OfflineInstanceWatch::default();
    seams.after_build = Some(watch.after_build(None));

    let (outcome, left_running, stopped_in, charged) = thread::scope(|scope| {
        let rendering = scope.spawn(|| {
            block_on_test(render_graph_offline_with(
                batch(impulse_track(json!([fx_device()]))),
                OfflineRenderRequest {
                    frames: LONG_RENDER_FRAMES,
                    sample_rate: EXPORT_RATE,
                    head: OfflineRenderHead::EngineFrameZero,
                },
                Some("export-at-quit".to_string()),
                Arc::clone(&ui) as Arc<dyn UiThread>,
                &state,
                &seams,
            ))
        });
        // The observable: the render is registered and has rendered a block.
        loop {
            let started = state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("export-at-quit")
                .is_some_and(|control| control.rendered_frames() > 0);
            if started {
                break;
            }
            assert!(
                !rendering.is_finished(),
                "the render ended before quit cancelled it"
            );
            thread::yield_now();
        }
        let mut charged = Duration::ZERO;
        let started = std::time::Instant::now();
        let left_running =
            crate::shutdown::stop_offline_renders(&state, ui.as_ref(), &mut |poll| {
                thread::sleep(poll);
                charged += poll;
                poll
            });
        let stopped_in = started.elapsed();
        let outcome = rendering.join().expect("the render thread returns");
        (outcome, left_running, stopped_in, charged)
    });

    let refusal = outcome
        .map(|bytes| bytes.len())
        .expect_err("a render cancelled at quit returns no print");
    assert!(
        refusal.to_string().starts_with(OFFLINE_RENDER_CANCELLED),
        "{refusal}"
    );
    assert_eq!(left_running, 0, "the render gave its slot back");
    assert!(
        charged < crate::shutdown::OFFLINE_RENDER_STOP_BUDGET,
        "the step stopped waiting before its budget ran out: {charged:?}"
    );
    assert!(
        stopped_in < crate::shutdown::SHELL_FORCE_EXIT_DEADLINE,
        "the step returned inside the shell's force-exit deadline: {stopped_in:?}"
    );
    watch.assert_every_instance_left_processing();
    watch.assert_every_instance_torn_down_on(&ui);
}

#[test]
fn a_cancel_mid_render_stops_it_and_releases_its_clap_instance_on_the_ui_thread() {
    a_cancel_mid_render_stops_the_render_of(Format::Clap);
}

#[test]
fn a_cancel_mid_render_stops_it_and_releases_its_vst3_instance_on_the_ui_thread() {
    a_cancel_mid_render_stops_the_render_of(Format::Vst3);
}
