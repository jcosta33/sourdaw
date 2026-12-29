//! Cancellation during mapping, construction and the live-state gate, and the
//! gate wait the seams observe.

use super::support::*;
use super::*;

/// A cancel that lands after the mapping, before any instance is constructed,
/// stops the build there: nothing is constructed for a render nobody wants.
#[test]
fn a_cancel_after_the_mapping_constructs_no_instance() {
    let fx = InstalledFx::create("cancel-before-construct");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.after_mapping = Some(Box::new(|state: &AppState| {
        cancel_graph_offline("render-mapped".to_string(), state).expect("the cancel lands");
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        Some("render-mapped"),
    )
    .expect_err("the render was cancelled before it built anything");

    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// A cancel that lands while the build is under way stops it before the next
/// restore and the next construction: the instance already built is released
/// on the UI thread and no further one is constructed.
#[test]
fn a_cancel_while_building_constructs_no_further_instance() {
    let fx = InstalledFx::create("cancel-while-building");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let second_fx_device = attach_second_live_fx(&fx, &state);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let first_restore = Mutex::new(Some((restoring, restore_released)));
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let Some((restoring, restore_released)) = first_restore.lock().expect("first").take()
        else {
            return;
        };
        restoring.send(()).expect("the test is watching the build");
        restore_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the restore");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device(), second_fx_device]))),
                &state,
                &ui,
                &seams,
                Some("render-building"),
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its first instance");
        cancel_graph_offline("render-building".to_string(), &state).expect("the cancel lands");
        release_restore.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled while building returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        ui.tasks_run(),
        2,
        "the first instance's construction and release ran; nothing further was built"
    );
    assert!(state
        .retired_engine_plugins
        .lock()
        .expect("retired")
        .is_empty());
}

/// A cancel that lands while the build waits its turn on the runtime gate,
/// behind an exclusive holder, is read once the gate is taken: nothing is
/// constructed for it. The seam runs after the check ahead of the wait, so
/// only a read behind the gate can see this cancel.
#[test]
fn a_cancel_while_the_build_waits_on_the_runtime_gate_constructs_no_instance() {
    let fx = InstalledFx::create("cancel-at-gate");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let gate_hold = crate::commands::plugins::hold_plugin_runtime_gate_exclusively();
    let (waiting, wait_reached) = mpsc::channel::<()>();
    let waiting = Mutex::new(waiting);
    let mut seams = fx.seams();
    seams.before_runtime_gate = Some(Box::new(move || {
        waiting
            .lock()
            .expect("waiting")
            .send(())
            .expect("the test is watching the gate");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-gated"),
            )
        });
        wait_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build reaches the runtime gate");
        cancel_graph_offline("render-gated".to_string(), &state).expect("the cancel lands");
        drop(gate_hold);
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled at the gate returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// A UI thread whose queue the test pumps itself, as the shell's loop does:
/// a task posted from a worker waits there, unrun, until the test drains it.
struct PumpedUiThread {
    posted: crate::host::ui_thread::PostedUiThread,
    announce_post: Mutex<mpsc::Sender<()>>,
}

impl UiThread for PumpedUiThread {
    fn is_ui_thread(&self) -> bool {
        false
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.posted.post_and_wait(task, || {
            self.announce_post
                .lock()
                .expect("announce")
                .send(())
                .expect("the test is watching the queue");
            Ok(())
        })
    }
}

/// Constructions the counting seam was asked for. A process static, because
/// the construct seam is a plain function; only one test reads it.
static COUNTED_CONSTRUCTIONS: AtomicUsize = AtomicUsize::new(0);

fn count_then_construct(
    backend: crate::commands::plugins::HostBackend,
    path: &str,
    descriptor_id: &str,
    sample_rate: f64,
    mode: ProcessMode,
) -> Result<HostedRuntime, daw_plugin_host::PluginError> {
    COUNTED_CONSTRUCTIONS.fetch_add(1, Ordering::SeqCst);
    create_hosted_runtime(backend, path, descriptor_id, sample_rate, mode)
}

/// A construction posted to the UI thread before quit cancels the render, and
/// run only after, opens no plugin: the hop reads the cancel itself, because
/// the hop's deadline bounds only the wait for the UI thread to start it.
#[test]
fn a_construction_posted_before_quit_and_run_after_it_opens_no_plugin() {
    let fx = InstalledFx::create("cancel-posted-construction");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let (announce_post, post_announced) = mpsc::channel();
    let ui = Arc::new(PumpedUiThread {
        posted: crate::host::ui_thread::PostedUiThread::new(Duration::from_secs(10)),
        announce_post: Mutex::new(announce_post),
    });
    COUNTED_CONSTRUCTIONS.store(0, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.construct = count_then_construct;

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-posted"),
            )
        });
        post_announced
            .recv_timeout(Duration::from_secs(10))
            .expect("the build posts its construction");
        cancel_every_offline_render(&state);
        ui.posted.drain();
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled at quit returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        COUNTED_CONSTRUCTIONS.load(Ordering::SeqCst),
        0,
        "the plugin was not opened"
    );
}

/// A cancel that lands between the last live state read and the first
/// construction stops the build before it waits on the runtime gate: with the
/// gate held, only the read ahead of the wait can end the render.
#[test]
fn a_cancel_between_the_capture_and_the_first_construction_runs_no_ui_task() {
    let fx = InstalledFx::create("cancel-before-first-construction");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = capture_then_cancel_the_render;
    let gate_hold = crate::commands::plugins::hold_plugin_runtime_gate_exclusively();
    let (finished, outcome) = mpsc::channel();

    thread::scope(|scope| {
        scope.spawn(|| {
            let _ = finished.send(render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some(CAPTURE_CANCELLED_RENDER),
            ));
        });
        let answered = outcome.recv_timeout(Duration::from_secs(5));
        drop(gate_hold);
        let refusal = answered
            .expect("the render ended while the runtime gate was still held")
            .expect_err("a render cancelled before its first construction returns no print");
        assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    });

    assert_eq!(ui.tasks_run(), 0, "no UI-thread task ran");
}

thread_local! {
    /// Whether this thread's live-state capture reports its gate wait's cancel
    /// reads; set by [`watch_gate_wait_then_read_live_state`].
    static GATE_WAIT_WATCHED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Set once a watched capture's gate wait has read the cancel and found none.
static GATE_WAIT_READ_NO_CANCEL: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Called by [`read_live_state`]'s gate-wait closure with each cancel read.
/// The gate wait calls that closure only after a failed take of the held gate,
/// so a read that found no cancel proves the capture is waiting on the gate and
/// that only a later read can see a cancel sent after it.
pub(crate) fn note_gate_wait_cancel_read(cancelled: bool) {
    if GATE_WAIT_WATCHED.get() && !cancelled {
        GATE_WAIT_READ_NO_CANCEL.store(true, Ordering::SeqCst);
    }
}

fn watch_gate_wait_then_read_live_state(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    GATE_WAIT_WATCHED.set(true);
    let read = read_live_state(runtime, state, render_control);
    GATE_WAIT_WATCHED.set(false);
    read
}

/// A capture waiting on the live instance's held control gate ends once the
/// render is cancelled, while the gate is still held.
///
/// The cancel is sent only once the gate wait has read it and found none, so
/// only a later read in that wait can end it. The hold then lets go on its own
/// `HELD_AFTER_CANCEL` after the cancel, inside the instance's gate deadline,
/// so a wait the cancel did not end takes the gate and the render returns only
/// after the gate is free. The observable is that ordering: the render has
/// returned and the gate is still held. A correct run still fails if the render
/// takes longer than `REACHES_GATE_WITHIN` to start waiting on the gate, or
/// longer than `HELD_AFTER_CANCEL` from the cancel to the gate probe.
#[test]
fn a_cancel_cuts_short_a_live_state_capture_waiting_on_a_held_control_gate() {
    const REACHES_GATE_WITHIN: Duration = Duration::from_secs(20);
    const HELD_AFTER_CANCEL: Duration = Duration::from_secs(20);
    const GATE_DEADLINE: Duration = Duration::from_secs(60);
    const _: () = assert!(
        REACHES_GATE_WITHIN.as_secs() + HELD_AFTER_CANCEL.as_secs() < GATE_DEADLINE.as_secs()
    );
    let fx = InstalledFx::create("cancel-held-gate");
    let state = AppState::default();
    let descriptor = processing_class(Format::Clap);
    let live = Arc::new(
        SharedHostedPlugin::new(live_runtime(&fx, Format::Clap, &descriptor))
            .with_control_gate_deadline(GATE_DEADLINE),
    );
    record_engine_instance(
        &state,
        Arc::clone(&live),
        fx.load_resolution(Format::Clap, &descriptor),
        DeviceKind::Effect,
        ENGINE_PLUGIN_ID,
    );
    register_material(&state);
    let ui = Arc::new(RecordingUiThread::start());
    GATE_WAIT_READ_NO_CANCEL.store(false, Ordering::SeqCst);
    let mut seams = fx.seams();
    seams.capture_state = watch_gate_wait_then_read_live_state;
    let (holding, hold_reached) = mpsc::channel::<()>();
    let (cancel_sent, cancel_reached) = mpsc::channel::<()>();
    let (release, released) = mpsc::channel::<()>();

    let (outcome, gate_after_render) = thread::scope(|scope| {
        let held = &live;
        scope.spawn(move || {
            let _ = held.with_control(OFFLINE_CONTROL_TIMEOUT, |_| {
                holding.send(()).expect("the test is watching the hold");
                if cancel_reached.recv_timeout(REACHES_GATE_WITHIN).is_ok() {
                    let _ = released.recv_timeout(HELD_AFTER_CANCEL);
                }
                Ok::<_, std::convert::Infallible>(())
            });
        });
        hold_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the live control gate is held");
        let rendering = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                Some("render-held-gate"),
            )
        });
        while !GATE_WAIT_READ_NO_CANCEL.load(Ordering::SeqCst) {
            assert!(
                !rendering.is_finished(),
                "the render ended before its capture waited on the held gate"
            );
            thread::yield_now();
        }
        cancel_graph_offline("render-held-gate".to_string(), &state).expect("the cancel lands");
        let _ = cancel_sent.send(());
        let outcome = rendering.join().expect("the render thread returns");
        let gate_after_render = live.try_with_control(Duration::from_millis(10), |_| {
            Ok::<_, std::convert::Infallible>(())
        });
        let _ = release.send(());
        (outcome, gate_after_render)
    });

    let refusal = outcome.expect_err("a render cancelled while capturing returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert!(
        matches!(
            gate_after_render,
            Err(crate::host::native_bridge::PluginControlError::Refused(
                PluginControlRefusal::GateBusy { .. }
            ))
        ),
        "the render returned while the hold still had the gate: {gate_after_render:?}"
    );
    assert_eq!(ui.tasks_run(), 0, "no instance was constructed");
}

/// Hold `runtime`'s control gate on a thread of its own until `release` is
/// sent or `at_most` passes; returns once the gate is held.
fn hold_control_gate<'scope>(
    scope: &'scope thread::Scope<'scope, '_>,
    runtime: &'scope SharedHostedPlugin,
    at_most: Duration,
) -> mpsc::Sender<()> {
    let (holding, hold_reached) = mpsc::channel::<()>();
    let (release, released) = mpsc::channel::<()>();
    scope.spawn(move || {
        let _ = runtime.with_control(OFFLINE_CONTROL_TIMEOUT, |_| {
            holding.send(()).expect("the test is watching the hold");
            let _ = released.recv_timeout(at_most);
            Ok::<_, std::convert::Infallible>(())
        });
    });
    hold_reached
        .recv_timeout(Duration::from_secs(10))
        .expect("the live control gate is held");
    release
}

/// A capture nobody cancelled waits the live instance's own gate deadline, as
/// a state save does, so an export started behind a gate held for longer than
/// the offline control timeout still prints.
#[test]
fn an_uncancelled_capture_waits_out_a_gate_held_past_the_offline_control_timeout() {
    let fx = InstalledFx::create("held-gate-print");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    let printed = thread::scope(|scope| {
        let release = hold_control_gate(scope, &live, Duration::from_secs(3));
        let printed = render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("render-held-print"),
        );
        let _ = release.send(());
        printed
    });

    printed.expect("the render waited out the hold and printed");
}

/// A capture that outwaits the live instance's own gate deadline gives the
/// state save's verdict: the render is refused as unresponsive and the live
/// instance is marked, which a try-lock capture would never do.
#[test]
fn a_capture_behind_a_gate_held_past_its_deadline_marks_the_live_instance_unresponsive() {
    let fx = InstalledFx::create("held-gate-verdict");
    let (state, _first) = state_with_live_fx(&fx, Format::Clap);
    let descriptor = processing_class(Format::Clap);
    let live = Arc::new(
        SharedHostedPlugin::new(live_runtime(&fx, Format::Clap, &descriptor))
            .with_control_gate_deadline(Duration::from_millis(150)),
    );
    record_engine_instance(
        &state,
        Arc::clone(&live),
        fx.load_resolution(Format::Clap, &descriptor),
        DeviceKind::Effect,
        ENGINE_PLUGIN_ID,
    );
    let ui = Arc::new(RecordingUiThread::start());
    let seams = fx.seams();

    thread::scope(|scope| {
        let release = hold_control_gate(scope, &live, Duration::from_secs(10));
        let refusal = render(
            batch(impulse_track(json!([fx_device()]))),
            &state,
            &ui,
            &seams,
            Some("render-held-verdict"),
        )
        .expect_err("a gate held past its deadline refuses the render");
        let later = live.try_with_control(Duration::from_millis(10), |_| {
            Ok::<_, std::convert::Infallible>(())
        });
        let _ = release.send(());

        assert!(refusal.contains("plugin-unresponsive:"), "{refusal}");
        assert!(
            matches!(
                later,
                Err(crate::host::native_bridge::PluginControlError::Refused(
                    PluginControlRefusal::Unresponsive { .. }
                ))
            ),
            "the live instance is marked unresponsive"
        );
    });
}
