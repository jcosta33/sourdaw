//! A reload under the same id mid-capture: state/file pairing, retired
//! runtimes, mapping-time reloads and engine-id replacement.

use super::support::*;
use super::*;

// ── A reload under the same id mid-capture ──────────────────────────────

thread_local! {
    /// The live instance a capture seam swaps in under the captured id.
    static RELOAD: RefCell<Option<(HostedRuntime, VettedRegistryEntry)>> = const { RefCell::new(None) };
}

/// The files offline instances were constructed from. Construction runs on
/// the UI thread, so this is a process static, written only by the one test
/// whose construct seam records into it.
static CONSTRUCTED_FROM: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn construct_recording_its_file(
    backend: HostBackend,
    path: &str,
    descriptor_id: &str,
    sample_rate: f64,
    mode: ProcessMode,
) -> Result<HostedRuntime, PluginError> {
    CONSTRUCTED_FROM
        .lock()
        .expect("constructed")
        .push(path.to_string());
    create_hosted_runtime(backend, path, descriptor_id, sample_rate, mode)
}

/// Read the live state, then unload the instance and load another file under
/// the same id before the read returns — what a graph rebuild can do.
fn capture_then_reload_under_the_same_id(
    runtime: &SharedHostedPlugin,
    state: &AppState,
    render_control: &OfflineRenderControl,
) -> Result<Vec<u8>, PluginCommandError> {
    let chunk = read_live_state(runtime, state, render_control)?;
    if let Some((reloaded, load_resolution)) = RELOAD.with(|reload| reload.borrow_mut().take()) {
        attach(state, reloaded, load_resolution, DeviceKind::Effect);
    }
    Ok(chunk)
}

/// The state an offline instance restores and the file it is built from are
/// one live load's: a reload under the instance's id between the state read
/// and the build never pairs the first load's state with the second's file.
#[test]
fn a_reload_under_the_same_id_never_pairs_one_loads_state_with_anothers_file() {
    let fx = InstalledFx::create("reload-first");
    let reloaded_fx = InstalledFx::create("reload-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    RELOAD.with(|reload| {
        *reload.borrow_mut() = Some((
            live_runtime(&reloaded_fx, Format::Clap, &descriptor),
            reloaded_fx.load_resolution(Format::Clap, &descriptor),
        ))
    });
    CONSTRUCTED_FROM.lock().expect("constructed").clear();
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.capture_state = capture_then_reload_under_the_same_id;
    seams.construct = construct_recording_its_file;

    let outcome = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    );

    assert!(
        RELOAD.with(|reload| reload.borrow().is_none()),
        "the reload landed during the state read"
    );
    // The record and its load were read together before the state read, so
    // the reload only moves the next render: this one prints the first load.
    outcome.expect("the render prints the load whose state it read");
    let constructed_from = CONSTRUCTED_FROM.lock().expect("constructed").clone();
    assert_eq!(
        constructed_from,
        vec![fx.clap_path.to_str().expect("utf8").to_string()],
        "the offline instance is built from the file whose state it restores"
    );
}

/// A live runtime reloaded away while the render reads its state is held by
/// the render alone once the read returns. That last reference is retired for
/// the sweep to tear down on the UI thread, never dropped on the render's own
/// thread.
#[test]
fn a_live_runtime_reloaded_away_during_its_state_read_is_retired_not_dropped_by_the_render() {
    let fx = InstalledFx::create("retired-first");
    let reloaded_fx = InstalledFx::create("retired-second");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let teardown_threads = Arc::new(Mutex::new(Vec::new()));
    live.witness_teardown(Arc::clone(&teardown_threads));
    let reloaded_away = Arc::downgrade(&live);
    drop(live);
    let descriptor = processing_class(Format::Clap);
    RELOAD.with(|reload| {
        *reload.borrow_mut() = Some((
            live_runtime(&reloaded_fx, Format::Clap, &descriptor),
            reloaded_fx.load_resolution(Format::Clap, &descriptor),
        ))
    });
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.capture_state = capture_then_reload_under_the_same_id;

    render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the render prints the load whose state it read");

    assert!(
        RELOAD.with(|reload| reload.borrow().is_none()),
        "the reload landed during the state read"
    );
    assert!(
        teardown_threads.lock().expect("teardown").is_empty(),
        "the reloaded-away runtime was not torn down by the render"
    );
    {
        let retired = state.retired_engine_plugins.lock().expect("retired");
        assert_eq!(retired.len(), 1, "the render's last reference is retired");
        assert!(
            std::ptr::eq(Arc::as_ptr(&retired[0]), reloaded_away.as_ptr()),
            "the retired runtime is the one reloaded away"
        );
    }

    state.sweep_retired_engine_plugins(ui.as_ref());
    assert_eq!(
        *teardown_threads.lock().expect("teardown"),
        vec![ui.thread_id],
        "the sweep tears it down on the UI thread"
    );
}

/// The mapping and the build read the live records under separate locks. A
/// reload under the instance's id between them — here an instrument from
/// another file, under another engine plugin id — is refused by the plugin the
/// batch was mapped against, and nothing is built.
#[test]
fn a_reload_between_the_mapping_and_the_build_refuses_the_render_by_name() {
    let fx = InstalledFx::create("replaced-first");
    let reloaded_fx = InstalledFx::create("replaced-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let reloaded = Arc::new(SharedHostedPlugin::new(live_runtime(
        &reloaded_fx,
        Format::Clap,
        &descriptor,
    )));
    let reload = Mutex::new(Some((
        reloaded,
        reloaded_fx.load_resolution(Format::Clap, &descriptor),
    )));
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), reloaded_fx.root.clone()]);
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reload.lock().expect("reload").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Generator,
                ENGINE_PLUGIN_ID + 1,
            );
        }
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect_err("a print of another plugin than the one mapped is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("its live instance was replaced while the render started"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
}

/// An engine plugin id restarts with the engine, so a replacement loaded from
/// another file whose plugin reports the same name and kind can land under the
/// very id the batch was mapped with. It is still not the plugin the batch was
/// mapped against, and the render refuses it by name.
#[test]
fn a_same_named_replacement_under_the_mapped_engine_id_refuses_the_render_by_name() {
    let fx = InstalledFx::create("same-name-first");
    let replacement_fx = InstalledFx::create("same-name-second");
    let (state, _live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let replacement = Arc::new(SharedHostedPlugin::new(live_runtime(
        &replacement_fx,
        Format::Clap,
        &descriptor,
    )));
    let reload = Mutex::new(Some((
        replacement,
        replacement_fx.load_resolution(Format::Clap, &descriptor),
    )));
    let mut seams = fx.seams();
    seams.scan_policy =
        PluginScanPolicy::with_allowed_roots(vec![fx.root.clone(), replacement_fx.root.clone()]);
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reload.lock().expect("reload").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Effect,
                ENGINE_PLUGIN_ID,
            );
        }
    }));

    let refusal = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .map(|print| print.len())
    .expect_err("a print of a replacement under the mapped id is refused");

    assert!(
        refusal.contains("'d-fx'")
            && refusal.contains("'Sourdaw Harness Fx'")
            && refusal.contains("its live instance was replaced while the render started"),
        "{refusal}"
    );
    assert_eq!(ui.tasks_run(), 0, "nothing is built");
}

/// The same live runtime re-attached under a new engine plugin id between the
/// mapping and the build is the plugin the batch was mapped against: the
/// render prints it, exactly as it prints with the id unchanged.
#[test]
fn an_unchanged_instance_re_attached_under_a_new_engine_id_still_prints() {
    let fx = InstalledFx::create("re-attached");
    let (state, live) = state_with_live_fx(&fx, Format::Clap);
    let ui = Arc::new(RecordingUiThread::start());
    let descriptor = processing_class(Format::Clap);
    let unchanged = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &fx.seams(),
        None,
    )
    .expect("the instance prints under the id it was mapped with");

    let reattach = Mutex::new(Some((live, fx.load_resolution(Format::Clap, &descriptor))));
    let mut seams = fx.seams();
    seams.after_mapping = Some(Box::new(move |state: &AppState| {
        if let Some((shared, load_resolution)) = reattach.lock().expect("reattach").take() {
            record_engine_instance(
                state,
                shared,
                load_resolution,
                DeviceKind::Effect,
                ENGINE_PLUGIN_ID + 1,
            );
        }
    }));

    let reattached = render(
        batch(impulse_track(json!([fx_device()]))),
        &state,
        &ui,
        &seams,
        None,
    )
    .expect("the same runtime under a new engine id prints");

    assert!(
        reattached.iter().any(|sample| *sample != 0.0),
        "the print carries the effect's output"
    );
    assert_frames_equal(&reattached, &unchanged);
}
