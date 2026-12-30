use super::super::*;
use super::support::*;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::AppState;
use crate::state::EnginePluginInstanceData;
use crate::state::PluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::ClapWrapper;
use std::future::Future;
use std::sync::Arc;

#[test]
fn close_all_waits_out_an_attach_in_transit_closes_its_gui_and_allows_reopen() {
    let state = AppState::default();
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("In Transit Fixture", vec![], true);
    let gui_threads = wrapper
        .engine_owned_command_fixture_gui_threads()
        .expect("the command fixture records its editor lifecycle threads");
    state.plugins.lock().expect("plugins lock").insert(
        "in-transit-close-all".to_string(),
        PluginInstanceData::dormant_fixture(wrapper.into()),
    );
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "in-transit-close-all".to_string(),
        &windows,
        &state,
    ))
    .expect("the dormant editor should open");
    let first_label = state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("in-transit-close-all")
        .cloned()
        .expect("the open must record a window label");

    let attach_lease =
        super::super::super::plugins::try_lock_plugin_lifecycle("in-transit-close-all")
            .expect("nothing else holds the lifecycle lease");
    let dormant = state
        .plugins
        .lock()
        .expect("plugins lock")
        .remove("in-transit-close-all")
        .expect("the dormant fixture should exist");
    let in_transit = EnginePluginInstanceData {
        engine_plugin_id: 42,
        runtime: dormant.plugin,
        name: "In Transit Fixture".to_string(),
        parameters: Vec::new(),
        has_gui: true,
        chain_kind: DeviceKind::Effect,
        parameter_events: None,
        load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
    };
    let gate = super::super::super::plugins::plugin_lifecycle_gate("in-transit-close-all");
    let idle_holders = Arc::strong_count(&gate);

    let report = std::thread::scope(|scope| {
        let closing =
            scope.spawn(|| crate::block_on_test(close_all_plugin_guis(&windows, &state)));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while Arc::strong_count(&gate) < idle_holders + 2 {
            assert!(
                !closing.is_finished(),
                "close_all_plugin_guis finished inside the attach move instead of waiting for it"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "close_all_plugin_guis never reached the lifecycle lease"
            );
            std::thread::yield_now();
        }

        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert("in-transit-close-all".to_string(), in_transit);
        drop(attach_lease);
        closing
            .join()
            .expect("the close-all thread should not panic")
            .expect("close_all_plugin_guis should succeed once the attach completes")
    });

    assert_eq!(report.closed_instance_ids, ["in-transit-close-all"]);
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    assert_eq!(
        recorded_threads(&gui_threads),
        [windows.thread_id, windows.thread_id],
        "the editor close must reach the plugin on the shell's thread"
    );
    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
    assert!(!windows.window_exists(&first_label));

    let reopened = crate::block_on_test(open_plugin_gui(
        "in-transit-close-all".to_string(),
        &windows,
        &state,
    ))
    .expect("reopening after close_all must succeed");
    assert!(reopened.is_open);
    assert_eq!(recorded_threads(&gui_threads).len(), 3);
}

#[test]
fn close_all_on_ui_thread_does_not_wait_on_held_lease_names_instance_and_keeps_window() {
    let state = Arc::new(AppState::default());
    insert_engine_owned_fixture(&state, "healthy-ui-instance", true);
    {
        let mut windows = state.plugin_windows.lock().expect("plugin_windows lock");
        windows.insert(
            "healthy-ui-instance".to_string(),
            "plugin-healthy:1".to_string(),
        );
        windows.insert(
            "in-transit-instance".to_string(),
            "plugin-in-transit:2".to_string(),
        );
    }
    let attach_lease =
        super::super::super::plugins::try_lock_plugin_lifecycle("in-transit-instance")
            .expect("nothing else holds the lifecycle lease");
    let host = Arc::new(DestroyTrackingUiHost::default());

    let (answer, answered) = std::sync::mpsc::channel();
    let worker = {
        let state = Arc::clone(&state);
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            let _ = answer.send(close_every_plugin_gui(Some(host.as_ref()), &state));
        })
    };
    let report = answered
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("close_every_plugin_gui on the UI thread must not wait on a held lease")
        .expect("close_every_plugin_gui should succeed");

    assert_eq!(report.closed_instance_ids, ["healthy-ui-instance"]);
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(
        report.errors[0].starts_with("in-transit-instance: "),
        "the error must name the unreached instance, got: {:?}",
        report.errors
    );
    assert_eq!(host.destroyed_labels(), ["plugin-healthy:1"]);
    {
        let windows = state.plugin_windows.lock().expect("plugin_windows lock");
        assert_eq!(
            windows.get("in-transit-instance").map(String::as_str),
            Some("plugin-in-transit:2"),
            "the unreached instance's window record must be kept"
        );
        assert!(windows.get("healthy-ui-instance").is_none());
    }

    drop(attach_lease);
    worker
        .join()
        .expect("the close-every worker should not panic");
}

#[test]
fn close_all_on_worker_keeps_window_and_names_instance_when_lease_held_past_transit_wait() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "healthy-worker", true);
    insert_engine_owned_fixture(&state, "stuck-in-transit", true);
    let windows = DedicatedUiWindowHost::start();
    crate::block_on_test(open_plugin_gui(
        "healthy-worker".to_string(),
        &windows,
        &state,
    ))
    .expect("healthy editor should open");
    crate::block_on_test(open_plugin_gui(
        "stuck-in-transit".to_string(),
        &windows,
        &state,
    ))
    .expect("stuck editor should open");
    let (healthy_label, stuck_label) = {
        let records = state.plugin_windows.lock().expect("plugin_windows lock");
        (
            records
                .get("healthy-worker")
                .cloned()
                .expect("healthy label recorded"),
            records
                .get("stuck-in-transit")
                .cloned()
                .expect("stuck label recorded"),
        )
    };

    let stuck_lease = super::super::super::plugins::try_lock_plugin_lifecycle("stuck-in-transit")
        .expect("nothing else holds the lifecycle lease");
    let in_transit = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove("stuck-in-transit")
        .expect("stuck fixture should be engine-owned");

    let (waited, report) = std::thread::scope(|scope| {
        let started = std::time::Instant::now();
        let closing =
            scope.spawn(|| crate::block_on_test(close_all_plugin_guis(&windows, &state)));
        let report = closing
            .join()
            .expect("the close-all thread should not panic")
            .expect("close_all_plugin_guis should return a report");
        let waited = started.elapsed();
        (waited, report)
    });

    assert!(
        waited >= ATTACH_TRANSIT_WAIT,
        "close_all_plugin_guis must wait out ATTACH_TRANSIT_WAIT before giving up: {waited:?}"
    );
    assert_eq!(report.closed_instance_ids, ["healthy-worker"]);
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(
        report.errors[0].starts_with("stuck-in-transit: "),
        "the error must name the unreached instance, got: {:?}",
        report.errors
    );
    {
        let records = state.plugin_windows.lock().expect("plugin_windows lock");
        assert_eq!(
            records.get("stuck-in-transit").map(String::as_str),
            Some(stuck_label.as_str())
        );
        assert!(records.get("healthy-worker").is_none());
    }
    assert!(windows.window_exists(&stuck_label));
    assert!(!windows.window_exists(&healthy_label));

    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .insert("stuck-in-transit".to_string(), in_transit);
    drop(stuck_lease);

    let retry = crate::block_on_test(close_all_plugin_guis(&windows, &state))
        .expect("second close_all_plugin_guis should succeed");
    assert_eq!(retry.closed_instance_ids, ["stuck-in-transit"]);
    assert!(retry.errors.is_empty(), "{:?}", retry.errors);
    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
    assert!(!windows.window_exists(&stuck_label));

    let reopened = crate::block_on_test(open_plugin_gui(
        "stuck-in-transit".to_string(),
        &windows,
        &state,
    ))
    .expect("reopening after retry close must succeed");
    assert!(reopened.is_open);
}

#[test]
fn close_all_on_worker_destroys_genuinely_absent_orphan_window_without_error() {
    let state = AppState::default();
    let windows = DedicatedUiWindowHost::start();
    let label = "plugin-ghost-orphan:1";
    let _orphan = windows
        .create_editor_window(label, "Ghost Orphan", "ghost-orphan")
        .expect("test window host should create orphan window");
    assert!(windows.window_exists(label));
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("ghost-orphan".to_string(), label.to_string());

    let report = crate::block_on_test(close_all_plugin_guis(&windows, &state))
        .expect("close_all_plugin_guis should clean up an absent orphan window");

    assert!(report.closed_instance_ids.is_empty());
    assert!(report.errors.is_empty(), "{:?}", report.errors);
    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
    assert!(!windows.window_exists(label));
}

#[test]
fn close_all_on_ui_thread_keeps_unreached_command_owned_window_when_store_is_busy() {
    let state = Arc::new(AppState::default());
    state.plugins.lock().expect("plugins lock").insert(
        "command-busy".to_string(),
        PluginInstanceData::dormant_fixture(
            ClapWrapper::new_engine_owned_command_fixture("Command Busy", vec![], true).into(),
        ),
    );
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "command-busy".to_string(),
            "plugin-command-busy:1".to_string(),
        );
    let host = Arc::new(DestroyTrackingUiHost::default());

    let held = state.plugins.lock().expect("plugins lock");
    let (answer, answered) = std::sync::mpsc::channel();
    let worker = {
        let state = Arc::clone(&state);
        let host = Arc::clone(&host);
        std::thread::spawn(move || {
            let _ = answer.send(close_every_plugin_gui(Some(host.as_ref()), &state));
        })
    };
    let report = answered
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("close_every_plugin_gui on the UI thread must not block on plugins lock")
        .expect("close_every_plugin_gui should return a report");
    drop(held);
    worker
        .join()
        .expect("the close-every worker should not panic");

    assert!(host.destroyed_labels().is_empty());
    assert_eq!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("command-busy")
            .map(String::as_str),
        Some("plugin-command-busy:1")
    );
    assert_eq!(
        report.errors,
        ["Command-owned plugin instances were busy; their editors were not closed"]
    );
}

#[test]
fn close_all_plugin_guis_on_ui_thread_does_not_wait_on_held_lease_and_keeps_window() {
    let state = AppState::default();
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "ui-async-held".to_string(),
            "plugin-ui-async-held:1".to_string(),
        );
    let attach_lease = super::super::super::plugins::try_lock_plugin_lifecycle("ui-async-held")
        .expect("nothing else holds the lifecycle lease");
    let host = DestroyTrackingUiHost::default();

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("test runtime should build");
    let _entered = runtime.enter();
    let mut closing = std::pin::pin!(close_all_plugin_guis(&host, &state));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    let std::task::Poll::Ready(result) = closing.as_mut().poll(&mut context) else {
        panic!("close_all_plugin_guis on the UI thread must resolve immediately without waiting on a held lease");
    };
    let report = result.expect("close_all_plugin_guis should return a report");

    assert!(report.closed_instance_ids.is_empty());
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(
        report.errors[0].starts_with("ui-async-held: "),
        "expected unreached instance error, got: {:?}",
        report.errors
    );
    assert!(host.destroyed_labels().is_empty());
    assert_eq!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("ui-async-held")
            .map(String::as_str),
        Some("plugin-ui-async-held:1")
    );

    drop(attach_lease);
}
