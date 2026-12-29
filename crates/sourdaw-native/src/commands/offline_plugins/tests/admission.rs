//! Admission: export-rate and render-id bounds, plugin unload, pending live
//! writes and the in-flight render limit.

use super::support::*;
use super::*;

/// A rate outside the range is refused before the live state is read or an
/// instance is built; a built-in-only render is held to the same range.
#[test]
fn the_export_sample_rate_is_bounded_before_anything_is_built() {
    let fx = InstalledFx::create("rate-bound");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let mut seams = fx.seams();
    seams.capture_state = |_, _, _| {
        Err(PluginCommandError::Control(
            PluginControlRefusal::TimedOut {
                plugin: "a refused rate reads no live state".to_string(),
            },
        ))
    };
    let render_at = |devices: Value, sample_rate: f64| {
        block_on_test(render_graph_offline_with(
            batch(impulse_track(devices)),
            OfflineRenderRequest {
                frames: 1_024,
                sample_rate,
                head: OfflineRenderHead::EngineFrameZero,
            },
            None,
            Arc::clone(&ui) as Arc<dyn UiThread>,
            &state,
            &seams,
        ))
        .map_err(|refusal| refusal.to_string())
    };

    for sample_rate in [7_999.0, 384_001.0, f64::NAN, f64::INFINITY] {
        for devices in [json!([fx_device()]), json!([])] {
            let refusal = render_at(devices, sample_rate).expect_err("the rate is refused");
            assert!(
                refusal
                    .contains("outside the offline render's supported range of 8000 to 384000 Hz"),
                "{refusal}"
            );
        }
    }
    assert_eq!(ui.tasks_run(), 0, "a refused rate builds nothing");

    for sample_rate in [8_000.0, 384_000.0] {
        render_at(json!([]), sample_rate).expect("a built-in-only render at the bound renders");
    }
}

/// The runtime gate covers an instance's vet and construction, not the rest
/// of the build: an unload of every plugin issued while an instance waits to
/// have its state restored completes before the export finishes building.
#[test]
fn an_unload_of_every_plugin_does_not_wait_out_an_exports_build() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let _serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
    let fx = InstalledFx::create("gate-scope");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (restoring, restore_reached) = mpsc::channel::<()>();
    let (release_restore, restore_released) = mpsc::channel::<()>();
    let restore_released = Mutex::new(restore_released);
    let mut seams = fx.seams();
    seams.before_restore = Some(Box::new(move || {
        let _ = restoring.send(());
        let _ = restore_released
            .lock()
            .expect("release")
            .recv_timeout(Duration::from_secs(30));
    }));

    let unloaded_while_building = thread::scope(|scope| {
        let building = scope.spawn(|| {
            render(
                batch(impulse_track(json!([fx_device()]))),
                &state,
                &ui,
                &seams,
                None,
            )
        });
        restore_reached
            .recv_timeout(Duration::from_secs(10))
            .expect("the build constructs its instance");
        let (unloaded, unload_done) = mpsc::channel();
        let state = &state;
        scope.spawn(move || {
            let reply = block_on_test(crate::commands::plugins::unload_plugin(
                None,
                &crate::host::plugin_window::NoWindowHost,
                state,
            ));
            let _ = unloaded.send(reply.map(|_| ()));
        });
        let outcome = unload_done.recv_timeout(Duration::from_secs(5));
        let still_building = !building.is_finished();
        let _ = release_restore.send(());
        let _ = building.join().expect("the build thread returns");
        (outcome, still_building)
    });

    let (outcome, still_building) = unloaded_while_building;
    // Unload-all takes the runtime gate exclusively before it reads which
    // instances exist, so its answering at all means the gate was free.
    outcome
        .expect("the unload completes while the export is still building")
        .expect("the unload answers");
    assert!(still_building, "the export had not finished building");
}

/// The live state read refuses while parameter writes wait for the live
/// engine, rather than draining them, so the render refuses by that reason and
/// builds nothing.
#[test]
fn a_live_instance_with_parameter_writes_pending_refuses_the_render_by_that_reason() {
    let fx = InstalledFx::create("pending-writes");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    live.enqueue_parameter(GAIN_PARAM_ID, 0.7)
        .expect("the write is queued for the live engine");
    assert!(live.has_pending_parameter_writes());

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect_err("a print past unprocessed parameter writes is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("the plugin has parameter writes pending"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
    assert!(
        live.has_pending_parameter_writes(),
        "the render leaves the live writes for the live engine"
    );
}

// ── (e2) Admission ──────────────────────────────────────────────────────

/// The seams of a render that holds its slot until `release` sends, after
/// announcing on `admitted` that it holds one.
fn holding_its_slot(
    fx: &InstalledFx,
    admitted: mpsc::Sender<()>,
    release: Arc<Mutex<mpsc::Receiver<()>>>,
) -> OfflinePluginSeams {
    let mut seams = fx.seams();
    let admitted = Mutex::new(admitted);
    seams.after_admission = Some(Box::new(move || {
        admitted
            .lock()
            .expect("admitted")
            .send(())
            .expect("the test is watching admission");
        release
            .lock()
            .expect("release")
            .recv_timeout(Duration::from_secs(10))
            .expect("the test releases the slot");
    }));
    seams
}

/// Renders in flight are bounded, the ones nobody can cancel included: past
/// the limit a render is refused by name before it maps or builds anything,
/// and a slot given back admits the next one.
#[test]
fn a_render_past_the_in_flight_limit_is_refused_by_name_until_a_slot_is_released() {
    let fx = InstalledFx::create("admission-limit");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let (admitted, admissions) = mpsc::channel();
    let (release_unnamed, unnamed_released) = mpsc::channel();
    let (release_named, named_released) = mpsc::channel();
    let holding_unnamed = holding_its_slot(
        &fx,
        admitted.clone(),
        Arc::new(Mutex::new(unnamed_released)),
    );
    let holding_named = holding_its_slot(&fx, admitted, Arc::new(Mutex::new(named_released)));
    let plain = fx.seams();
    let with_the_fx = || batch(impulse_track(json!([fx_device()])));
    let built_in_only = || batch(impulse_track(json!([])));

    thread::scope(|scope| {
        let unnamed = scope.spawn(|| render(built_in_only(), &state, &ui, &holding_unnamed, None));
        let named =
            scope.spawn(|| render(built_in_only(), &state, &ui, &holding_named, Some("held")));
        for _ in 0..MAX_OFFLINE_RENDERS_IN_FLIGHT {
            admissions
                .recv_timeout(Duration::from_secs(10))
                .expect("each held render is admitted");
        }

        let refusal = render(with_the_fx(), &state, &ui, &plain, Some("over"))
            .map(|print| print.len())
            .expect_err("a render past the limit is refused");
        assert!(
            refusal.starts_with(OFFLINE_RENDER_LIMIT_REACHED),
            "{refusal}"
        );
        assert_eq!(ui.tasks_run(), 0, "the refused render built nothing");
        assert!(
            state
                .offline_renders
                .lock()
                .expect("renders")
                .in_flight("over")
                .is_none(),
            "a refused render is not registered"
        );

        release_unnamed
            .send(())
            .expect("the unnamed render is waiting");
        unnamed
            .join()
            .expect("the unnamed render returns")
            .expect("the unnamed render prints");
        render(with_the_fx(), &state, &ui, &plain, Some("after"))
            .expect("a released slot admits the next render");

        release_named.send(()).expect("the named render is waiting");
        named
            .join()
            .expect("the named render returns")
            .expect("the named render prints");
    });
}
