use super::*;

/// The rescan's text pass blocks inside its first text read, a parameter
/// write lands in the cache, and the pass is released. The write is newer
/// than the contract the pass was reading, and its text is not the new
/// value's.
#[test]
fn a_rescan_keeps_a_parameter_write_that_lands_during_its_text_pass() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&calls);
    let (started, text_read_started) = std::sync::mpsc::channel::<()>();
    let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
    let started = Mutex::new(started);
    let text_read_may_finish = Mutex::new(text_read_may_finish);
    let mut shaped = fixture_parameter(3);
    shaped.display_text = Some("2.50 kHz".to_string());
    let (engine_plugins, runtime) = rescan_fixture_observing(
        vec![shaped],
        true,
        Some(Box::new(move || {
            // Call 0 is the enumeration, 1 the first text read.
            if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                return;
            }
            started
                .lock()
                .expect("the started channel is free")
                .send(())
                .expect("the test thread awaits the text read");
            text_read_may_finish
                .lock()
                .expect("the go channel is free")
                .recv()
                .expect("the test thread releases the text read");
        })),
    );
    let sink = Arc::new(RecordingEventSink::default());

    let rescanning = (
        Arc::clone(&runtime),
        Arc::clone(&engine_plugins),
        Arc::clone(&sink),
    );
    let rescan = std::thread::spawn(move || {
        let (runtime, engine_plugins, sink) = rescanning;
        rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            sink.as_ref(),
            &CountingUiThread::default(),
        )
    });
    text_read_started
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the rescan reaches its text pass");
    {
        let mut guard = engine_plugins.lock().expect("engine_plugins lock");
        go.send(()).expect("the text read awaits its release");
        let instance = guard.get_mut("inst-1").expect("the instance is in the map");
        instance.parameters[0].value = 0.9;
        instance.parameters[0].display_text = None;
    }
    assert!(rescan.join().expect("the rescan must not panic").is_ok());

    let cached: Vec<(f64, Option<String>)> = engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .get("inst-1")
        .expect("the instance is in the map")
        .parameters
        .iter()
        .map(|parameter| (parameter.value, parameter.display_text.clone()))
        .collect();
    assert_eq!(
        cached,
        vec![(0.9, None)],
        "a write during the text pass keeps its value and takes no text read for the old one"
    );
}

/// The frontend re-reads the list when the rescan event arrives, so the
/// event must not go out while the text pass is still reading: that first
/// re-read would find no text. The pass is parked at its first text read,
/// no event may have been emitted, and releasing it emits exactly one.
#[test]
fn a_rescan_emits_its_event_only_after_its_text_pass() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&calls);
    let (started, text_read_started) = std::sync::mpsc::channel::<()>();
    let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
    let started = Mutex::new(started);
    let text_read_may_finish = Mutex::new(text_read_may_finish);
    let mut shaped = fixture_parameter(3);
    shaped.display_text = Some("2.50 kHz".to_string());
    let (engine_plugins, runtime) = rescan_fixture_observing(
        vec![shaped],
        true,
        Some(Box::new(move || {
            // Call 0 is the enumeration, 1 the first text read.
            if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                return;
            }
            started
                .lock()
                .expect("the started channel is free")
                .send(())
                .expect("the test thread awaits the text read");
            text_read_may_finish
                .lock()
                .expect("the go channel is free")
                .recv()
                .expect("the test thread releases the text read");
        })),
    );
    let sink = Arc::new(RecordingEventSink::default());

    let rescanning = (
        Arc::clone(&runtime),
        Arc::clone(&engine_plugins),
        Arc::clone(&sink),
    );
    let rescan = std::thread::spawn(move || {
        let (runtime, engine_plugins, sink) = rescanning;
        rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            sink.as_ref(),
            &CountingUiThread::default(),
        )
    });
    text_read_started
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the rescan reaches its text pass");
    let events_during_the_pass = sink.events();
    go.send(()).expect("the text read awaits its release");
    assert!(rescan.join().expect("the rescan must not panic").is_ok());

    assert_eq!(
        events_during_the_pass,
        Vec::new(),
        "no event goes out while the text pass is still reading"
    );
    assert_eq!(sink.events().len(), 1, "the event follows the text pass");
}

/// The rescan's text pass blocks inside its first text read. A rescan means
/// the plugin may have renamed or rescaled its controls, so the text cached
/// for an entry whose value is unchanged is suspect and is not carried
/// into the cache while the pass runs.
#[test]
fn a_rescan_does_not_carry_the_cached_text_of_an_unchanged_value_during_its_text_pass() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&calls);
    let (started, text_read_started) = std::sync::mpsc::channel::<()>();
    let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
    let started = Mutex::new(started);
    let text_read_may_finish = Mutex::new(text_read_may_finish);
    let mut shaped = fixture_parameter(3);
    shaped.display_text = Some("2.50 kHz".to_string());
    let (engine_plugins, runtime) = rescan_fixture_observing(
        vec![shaped],
        true,
        Some(Box::new(move || {
            // Call 0 is the enumeration, 1 the first text read.
            if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                return;
            }
            started
                .lock()
                .expect("the started channel is free")
                .send(())
                .expect("the test thread awaits the text read");
            text_read_may_finish
                .lock()
                .expect("the go channel is free")
                .recv()
                .expect("the test thread releases the text read");
        })),
    );
    {
        let mut guard = engine_plugins.lock().expect("engine_plugins lock");
        let instance = guard.get_mut("inst-1").expect("the instance is in the map");
        let mut seeded = fixture_parameter(3);
        seeded.display_text = Some("old text".to_string());
        instance.parameters = vec![seeded];
    }
    let sink = Arc::new(RecordingEventSink::default());

    let rescanning = (
        Arc::clone(&runtime),
        Arc::clone(&engine_plugins),
        Arc::clone(&sink),
    );
    let rescan = std::thread::spawn(move || {
        let (runtime, engine_plugins, sink) = rescanning;
        rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            sink.as_ref(),
            &CountingUiThread::default(),
        )
    });
    text_read_started
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the rescan reaches its text pass");
    let during_the_pass: Vec<Option<String>> = engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .get("inst-1")
        .expect("the instance is in the map")
        .parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect();
    go.send(()).expect("the text read awaits its release");
    assert!(rescan.join().expect("the rescan must not panic").is_ok());

    assert_eq!(
        during_the_pass,
        vec![None],
        "a rescanned contract is cached without the text of the one it replaced"
    );
}

/// The rescan's text pass blocks inside its first text read, the instance
/// is unloaded and reloaded under the same id, and the pass is released.
/// The new record holds a different runtime, so text read from the old one
/// must not land on it even though the parameter id and value match.
#[test]
fn a_rescan_text_pass_does_not_text_a_record_reloaded_under_the_same_id() {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&calls);
    let (started, text_read_started) = std::sync::mpsc::channel::<()>();
    let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
    let started = Mutex::new(started);
    let text_read_may_finish = Mutex::new(text_read_may_finish);
    let mut shaped = fixture_parameter(3);
    shaped.display_text = Some("2.50 kHz".to_string());
    let (engine_plugins, runtime) = rescan_fixture_observing(
        vec![shaped],
        true,
        Some(Box::new(move || {
            // Call 0 is the enumeration, 1 the first text read.
            if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 1 {
                return;
            }
            started
                .lock()
                .expect("the started channel is free")
                .send(())
                .expect("the test thread awaits the text read");
            text_read_may_finish
                .lock()
                .expect("the go channel is free")
                .recv()
                .expect("the test thread releases the text read");
        })),
    );
    let sink = Arc::new(RecordingEventSink::default());

    let rescanning = (
        Arc::clone(&runtime),
        Arc::clone(&engine_plugins),
        Arc::clone(&sink),
    );
    let rescan = std::thread::spawn(move || {
        let (runtime, engine_plugins, sink) = rescanning;
        rescan_parameters(
            &runtime,
            "inst-1",
            &engine_plugins,
            sink.as_ref(),
            &CountingUiThread::default(),
        )
    });
    text_read_started
        .recv_timeout(std::time::Duration::from_secs(10))
        .expect("the rescan reaches its text pass");
    let mut reloaded_wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Reloaded Fixture", vec![], false);
    reloaded_wrapper.set_engine_owned_command_fixture_parameters(vec![fixture_parameter(3)]);
    let reloaded_parameters = reloaded_wrapper.get_parameters();
    let reloaded_runtime = Arc::new(SharedHostedPlugin::new(reloaded_wrapper.into()));
    {
        let mut guard = engine_plugins.lock().expect("engine_plugins lock");
        go.send(()).expect("the text read awaits its release");
        guard.remove("inst-1");
        guard.insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 12,
                runtime: Arc::clone(&reloaded_runtime),
                name: "Reloaded Fixture".to_string(),
                parameters: reloaded_parameters,
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
    }
    assert!(rescan.join().expect("the rescan must not panic").is_ok());

    let guard = engine_plugins.lock().expect("engine_plugins lock");
    let record = guard.get("inst-1").expect("the instance is in the map");
    assert!(Arc::ptr_eq(&record.runtime, &reloaded_runtime));
    let cached_text: Vec<Option<String>> = record
        .parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect();
    assert_eq!(
        cached_text,
        vec![None],
        "text read from the unloaded runtime must not land on the reloaded record"
    );
}
