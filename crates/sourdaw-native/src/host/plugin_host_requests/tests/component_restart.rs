use super::*;

#[test]
fn a_component_restart_is_carried_to_the_ui_thread() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Restart Fixture", vec![], false);
    let runtime = SharedHostedPlugin::new(wrapper.into());
    let ui = CountingUiThread::default();

    assert_eq!(restart_component(&runtime, "inst-1", Some(&ui)), Ok(()));

    assert_eq!(
        ui.lent.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the restart runs on the UI thread, never on the watcher"
    );
}

#[test]
fn a_component_restart_wake_reaches_the_registered_ui_thread() {
    let ui = Arc::new(CountingUiThread::default());
    let _registered = registered_ui_thread_guard(None);
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    let (engine_plugins, runtime) = rescan_fixture(vec![], false);
    let events = RecordingEventSink::default();

    assert_eq!(
        carry_request(
            &runtime,
            "inst-1",
            PluginHostRequest::ComponentRestart,
            &engine_plugins,
            &events,
        ),
        Ok(())
    );
    assert_eq!(
        ui.lent.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the wake carries the restart to the thread the shell registered"
    );
}

/// The refused wake runs nothing, so the plugin's ask is still standing for
/// the next one; a restart run on the calling thread would have consumed it.
#[test]
fn a_component_restart_wake_with_no_ui_thread_registered_is_refused_not_parked() {
    let _registered = registered_ui_thread_guard(None);
    let bundle = InstalledVst3::create("component-restart-no-ui");
    let runtime = Arc::new(restart_asking_vst3(&bundle));
    let engine_plugins: EnginePlugins = Arc::new(Mutex::new(HashMap::new()));
    let events = RecordingEventSink::default();

    let again = serve_queued_request(
        ("inst-1".to_string(), PluginHostRequest::ComponentRestart, 0),
        |instance_id, request| {
            carry_request(&runtime, instance_id, request, &engine_plugins, &events)
        },
        || runtime.ensure_public_control_allowed().is_ok(),
    );
    assert_eq!(
        again, None,
        "an ask no thread can carry is reported once, not queued to spin"
    );
    assert_eq!(
        runtime.with_control(CONTROL_TIMEOUT, |plugin| plugin
            .apply_component_restart()
            .map_err(|error| error.to_string())),
        Ok(true),
        "the refused wake ran nothing, so the plugin's ask is still standing"
    );
}

/// On the VST3 restart path, the restart reactivates the component, so it
/// runs excluding `process` — but only once it has landed on the UI
/// thread. While the shell has not taken it, the plugin's blocks are served.
#[test]
fn a_component_restart_waiting_for_the_ui_thread_leaves_the_audio_seam_free() {
    let bundle = InstalledVst3::create("component-restart-parked");
    let runtime = restart_asking_vst3(&bundle);
    let (posted, was_posted) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    let ui = ParkingUiThread {
        posted: Mutex::new(posted),
        release: Mutex::new(released),
    };

    let (free, restarted) = std::thread::scope(|scope| {
        let restarting = scope.spawn(|| restart_component(&runtime, "inst-1", Some(&ui)));
        was_posted
            .recv_timeout(Duration::from_secs(10))
            .expect("the restart must be handed to the UI thread");
        let free = runtime.try_claim_control().is_some();
        release.send(()).expect("the UI thread is parked");
        (
            free,
            restarting.join().expect("the restart should not panic"),
        )
    });

    assert!(
        free,
        "the audio thread must be able to claim the plugin while its restart waits for the \
         UI thread"
    );
    assert_eq!(restarted, Ok(()));
    assert_eq!(
        runtime.with_control(CONTROL_TIMEOUT, |plugin| plugin
            .apply_component_restart()
            .map_err(|error| error.to_string())),
        Ok(false),
        "the restart ran once the UI thread took it, so no ask is left standing"
    );
}
