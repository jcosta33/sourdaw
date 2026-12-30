use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

#[test]
fn a_clap_rescan_leaves_a_replacement_contract_untouched_during_enumeration() {
    let (started, enumeration_started) = std::sync::mpsc::channel();
    let (resume, enumeration_may_finish) = std::sync::mpsc::channel();
    let enumeration_may_finish = Mutex::new(enumeration_may_finish);
    let first_call = AtomicBool::new(true);
    let mut old_parameter = fixture_parameter(3);
    old_parameter.name = "Old cutoff".to_string();
    old_parameter.value = 0.25;
    old_parameter.display_text = Some("old vendor text".to_string());
    let (engine_plugins, old_runtime) = rescan_fixture_observing(
        vec![old_parameter],
        true,
        Some(Box::new(move || {
            if !first_call.swap(false, Ordering::AcqRel) {
                return;
            }
            started
                .send(())
                .expect("the test awaits the old enumeration");
            enumeration_may_finish
                .lock()
                .expect("the enumeration release channel")
                .recv_timeout(Duration::from_secs(10))
                .expect("the test releases the old enumeration");
        })),
    );

    let mut fresh_parameter = fixture_parameter(7);
    fresh_parameter.name = "Replacement resonance".to_string();
    fresh_parameter.value = 0.75;
    fresh_parameter.unit = Some("dB".to_string());
    fresh_parameter.display_text = Some("fresh vendor text".to_string());
    let fresh_contract = serde_json::to_value(vec![fresh_parameter.clone()])
        .expect("the fresh contract serializes");
    let (replacement_plugins, replacement_runtime) = rescan_fixture(vec![fresh_parameter], true);
    let mut replacement = replacement_plugins
        .lock()
        .expect("the replacement map")
        .remove("inst-1")
        .expect("the replacement fixture is loaded");
    let mut cached_parameter = fixture_parameter(11);
    cached_parameter.name = "Seeded replacement cache".to_string();
    cached_parameter.value = 0.9;
    cached_parameter.min_value = -2.0;
    cached_parameter.max_value = 2.0;
    cached_parameter.display_text = Some("seeded cache text".to_string());
    replacement.parameters = vec![cached_parameter];
    replacement.engine_plugin_id = 22;
    replacement.name = "Replacement instance".to_string();
    let cached_contract = serde_json::to_value(&replacement.parameters)
        .expect("the seeded contract serializes");
    let events = Arc::new(RecordingEventSink::default());

    let rescanning_plugins = Arc::clone(&engine_plugins);
    let rescanning_events = Arc::clone(&events);
    let (finished, rescan_finished) = std::sync::mpsc::channel();
    let rescan = std::thread::spawn(move || {
        let result = rescan_parameters(
            &old_runtime,
            "inst-1",
            &rescanning_plugins,
            rescanning_events.as_ref(),
            &CountingUiThread::default(),
        );
        finished.send(()).expect("the test awaits completion");
        result
    });
    enumeration_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the old rescan reaches its enumeration");
    engine_plugins
        .lock()
        .expect("the engine map")
        .insert("inst-1".to_string(), replacement);
    resume.send(()).expect("the old enumeration awaits release");
    rescan_finished
        .recv_timeout(Duration::from_secs(10))
        .expect("the stale rescan completes");
    rescan
        .join()
        .expect("the stale rescan does not panic")
        .expect("the stale rescan returns successfully");

    {
        let guard = engine_plugins.lock().expect("the engine map");
        let record = guard.get("inst-1").expect("the replacement remains loaded");
        assert!(Arc::ptr_eq(&record.runtime, &replacement_runtime));
        assert_eq!(record.engine_plugin_id, 22);
        assert_eq!(record.name, "Replacement instance");
        assert_eq!(
            serde_json::to_value(&record.parameters).expect("the cache serializes"),
            cached_contract,
            "the old enumeration must not overwrite the replacement's cached contract"
        );
    }
    assert!(events.events().is_empty());

    rescan_parameters(
        &replacement_runtime,
        "inst-1",
        &engine_plugins,
        events.as_ref(),
        &CountingUiThread::default(),
    )
    .expect("the replacement's own flagged rescan succeeds");

    let guard = engine_plugins.lock().expect("the engine map");
    let record = guard.get("inst-1").expect("the replacement remains loaded");
    assert!(Arc::ptr_eq(&record.runtime, &replacement_runtime));
    assert_eq!(
        serde_json::to_value(&record.parameters).expect("the refreshed cache serializes"),
        fresh_contract
    );
    assert_eq!(
        events.events(),
        vec![(
            PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
            serde_json::json!({ "instance_id": "inst-1" }),
        )]
    );
}
