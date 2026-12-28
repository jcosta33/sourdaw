//! Controller state read again after a restore moves a mapping, and the
//! UI-thread timing that leaves the export its map.

use super::support::*;
use super::*;

// ── A restore that changes what the controller answers ──────────────────

fn state_with_live_emitter(fx: &InstalledFx) -> (AppState, Arc<SharedHostedPlugin>) {
    let descriptor = format_class_id(&VST3_EMITTER_CLASS_ID);
    state_with_live_class(fx, Format::Vst3, &descriptor)
}

/// Write one of the emitter's controller switches, on the UI thread.
fn switch_emitter(live: &SharedHostedPlugin, ui: &RecordingUiThread, param_id: u32) {
    live.with_control_on_ui_thread(Duration::from_secs(2), ui, move |plugin| {
        plugin.set_parameter(param_id, 1.0);
    })
    .expect("the switch is written on the UI thread");
}

/// What the emitter reports for one block carrying the mod wheel at 64: half
/// that value for the modulated control while CC1 drives `Drive`, a quarter
/// once CC1 has moved.
fn mod_wheel_reports(runtime: &SharedHostedPlugin) -> Vec<PluginParameterEvent> {
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            let queue = plugin
                .parameter_event_queue()
                .expect("a VST3 instance reports parameter events");
            let mut events = Vec::new();
            queue.drain(&mut events);
            events.clear();
            let silence = [0.0f32; 64];
            let (mut left, mut right) = ([0.0f32; 64], [0.0f32; 64]);
            HostedPluginRuntime::process_with_midi_and_parameters(
                plugin,
                &[&silence, &silence],
                &mut [&mut left, &mut right],
                64,
                &[HostMidiEvent {
                    message: HostMidiMessage::ControlChange {
                        controller: 1,
                        value: 64,
                    },
                    ..HostMidiEvent::default()
                }],
                &[],
            );
            queue.drain(&mut events);
            Ok::<_, String>(events)
        })
        .expect("the instance processes a block")
}

fn modulated_at(share: f64) -> Vec<PluginParameterEvent> {
    vec![PluginParameterEvent::value(
        MODULATED_PARAM_ID,
        64.0 / 127.0 * share,
    )]
}

#[test]
fn an_export_reads_the_controller_again_after_a_restore_moves_a_mapping() {
    let fx = InstalledFx::create("restore-remap");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = RecordingUiThread::start();
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    live.with_control_on_ui_thread(Duration::from_secs(2), &ui, |plugin| {
        plugin.apply_component_restart().map(|_| ())
    })
    .expect("the live instance answers")
    .expect("the live re-read runs");
    let live_reports = mod_wheel_reports(&live);
    assert_eq!(live_reports, modulated_at(0.25), "the live mapping moved");

    let mut seams = fx.seams();
    let offline_reports = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&offline_reports);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        *recorded.lock().expect("reports") = mod_wheel_reports(&runtimes[0]);
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the emitter renders offline");

    assert_eq!(*offline_reports.lock().expect("reports"), live_reports);
}

#[test]
fn a_restore_that_changes_the_buses_and_a_mapping_is_re_read_with_no_reactivation() {
    let fx = InstalledFx::create("restore-io-changed");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = RecordingUiThread::start();
    switch_emitter(&live, &ui, IO_CHANGED_ON_RESTORE_PARAM_ID);
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);

    let mut seams = fx.seams();
    let observed = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&observed);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        let chunk = runtimes[0]
            .get_state_after_pending_parameters_drain(Duration::from_secs(2))
            .expect("the offline instance gives its state");
        let activations = decode_vst3_container(&chunk).expect("a VST3 container").0[1];
        // Read first: the call below would read the controller again itself.
        let reports = mod_wheel_reports(&runtimes[0]);
        let was_waiting = runtimes[0]
            .with_control(Duration::from_secs(2), |plugin| {
                plugin.apply_component_restart()
            })
            .expect("the offline instance restarts when asked");
        *recorded.lock().expect("observed") = Some((activations, was_waiting, reports));
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("a waiting bus change does not fail the export");

    assert_eq!(
        *observed.lock().expect("observed"),
        Some((1, true, modulated_at(0.25))),
        "activated once by construction, the mapping re-read and the bus change still waiting"
    );
}

/// A cancel that lands once a restore has left a re-read due posts nothing to
/// the UI thread, whose answer a quit does not wait for.
#[test]
fn a_cancel_before_the_re_read_ends_the_render_without_posting_it() {
    let fx = InstalledFx::create("cancel-before-re-read");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = RecordingUiThread::start();
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    let queued = Arc::new(Mutex::new(Vec::<Arc<UiThreadTask>>::new()));
    let shell = StallingUiThread {
        ui: &ui,
        stalled: Arc::new(AtomicBool::new(true)),
        queued: Arc::clone(&queued),
    };
    let (reading, re_read_reached) = mpsc::channel::<()>();
    let (release_re_read, re_read_released) = mpsc::channel::<()>();
    let re_read_handshake = Mutex::new((reading, re_read_released));
    let mut seams = fx.seams();
    seams.before_re_read = Some(Box::new(move || {
        let (reading, re_read_released) = &*re_read_handshake.lock().expect("handshake");
        reading.send(()).expect("the test is watching the build");
        re_read_released
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the re-read");
    }));

    let outcome = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &shell,
                &seams,
                Some("render-re-read"),
            )
        });
        re_read_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the restore leaves a re-read due");
        cancel_graph_offline("render-re-read".to_string(), &state).expect("the cancel lands");
        release_re_read.send(()).expect("the build is waiting");
        building.join().expect("the build thread returns")
    });

    let refusal = outcome.expect_err("a render cancelled before its re-read returns no print");
    assert!(refusal.starts_with(OFFLINE_RENDER_CANCELLED), "{refusal}");
    assert_eq!(
        queued.lock().expect("queued").len(),
        0,
        "no call with a deadline reached the UI thread"
    );
}

/// A shell that, once `stalled` is set, does not start the next call that
/// carries a deadline: the call is withdrawn unrun and stays in `queued` for
/// the queue's next turn.
struct StallingUiThread<'a> {
    ui: &'a RecordingUiThread,
    stalled: Arc<AtomicBool>,
    queued: Arc<Mutex<Vec<Arc<UiThreadTask>>>>,
}

impl UiThread for StallingUiThread<'_> {
    fn is_ui_thread(&self) -> bool {
        self.ui.is_ui_thread()
    }

    fn run_on_ui_thread(
        &self,
        task: &Arc<UiThreadTask>,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        self.ui.run_on_ui_thread(task)
    }

    fn run_on_ui_thread_within(
        &self,
        task: &Arc<UiThreadTask>,
        _deadline: Duration,
    ) -> Result<(), crate::host::ui_thread::UiThreadError> {
        if !self.stalled.swap(false, Ordering::SeqCst) {
            return self.run_on_ui_thread(task);
        }
        self.queued.lock().expect("queued").push(Arc::clone(task));
        assert!(task.withdraw(), "nothing has started the call");
        Err(crate::host::ui_thread::UiThreadError::NotRunInTime)
    }
}

#[test]
fn a_re_read_the_ui_thread_does_not_start_in_time_leaves_the_export_its_map() {
    let fx = InstalledFx::create("restore-stalled");
    let (state, live) = state_with_live_emitter(&fx);
    let ui = RecordingUiThread::start();
    switch_emitter(&live, &ui, REMAP_CC1_PARAM_ID);
    let stalled = Arc::new(AtomicBool::new(false));
    let queued = Arc::new(Mutex::new(Vec::<Arc<UiThreadTask>>::new()));
    let shell = StallingUiThread {
        ui: &ui,
        stalled: Arc::clone(&stalled),
        queued: Arc::clone(&queued),
    };

    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || stalled.store(true, Ordering::SeqCst)));
    let observed = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&observed);
    seams.after_build = Some(Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
        let late = std::mem::take(&mut *queued.lock().expect("queued"));
        for task in &late {
            task.run();
        }
        *recorded.lock().expect("observed") = Some((late.len(), mod_wheel_reports(&runtimes[0])));
    }));

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &shell,
        &seams,
        None,
    )
    .expect("a re-read that did not run does not fail the export");

    assert_eq!(
        *observed.lock().expect("observed"),
        Some((1, modulated_at(0.5))),
        "one call was withdrawn, and the export keeps the map it was built with"
    );
}
