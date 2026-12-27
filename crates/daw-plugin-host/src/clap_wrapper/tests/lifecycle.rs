//! Loading, entry lifecycle, offline construction and construction exits.

use super::support::*;
use super::*;

// ── Entry init/deinit pairing on unload ─────────────────────────────
//
// CLAP pairs `clap_entry.init`/`deinit` per entry, with `deinit` strictly
// after every plugin instance from that bundle is destroyed. `ClapModule`
// owns the shared DSO handle and runs `deinit` once when its final `Arc`
// drops — after `ClapWrapper::drop` has deactivated and destroyed its
// instance.

#[test]
fn a_dropped_wrapper_deinits_the_entry_after_destroying_the_plugin() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let wrapper = unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const RECORDING_ENTRY,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .expect("the recording fake loads");

    drop(wrapper);

    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "plugin_activate",
            "plugin_deactivate",
            "plugin_destroy",
            "entry_deinit",
        ],
        "deinit must run exactly once, after the instance's deactivate/destroy — \
             the CLAP spec places it after every plugin instance is destroyed"
    );
}

#[test]
fn a_load_that_fails_after_entry_init_still_deinits_the_entry() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let error = unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const NULL_FACTORY_ENTRY,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .err()
    .expect("an entry whose factory query returns null must not load");

    assert!(matches!(error, ClapError::NullFactory));
    assert_eq!(error.to_string(), "Plugin factory is null");
    assert_eq!(
        entry_lifecycle(),
        ["entry_deinit"],
        "every early return after a successful init must release the entry it initialised"
    );
}

#[test]
fn a_plugin_init_failure_destroys_the_instance_and_still_deinits_the_entry() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let error = unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const FAILING_PLUGIN_ENTRY,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .err()
    .expect("a plugin whose init returns false must not load");

    assert!(matches!(error, ClapError::PluginInitFailed));
    assert_eq!(error.to_string(), "plugin.init() returned false");
    assert_eq!(
        entry_lifecycle(),
        ["plugin_destroy", "entry_deinit"],
        "the deepest early return still destroys the half-built instance and deinits"
    );
}

#[test]
fn defect_6764_an_unreadable_port_layout_destroys_the_instance_before_deinit() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let error = unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const UNREADABLE_PORTS_ENTRY,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .err()
    .expect("a plugin whose port list cannot be read must not load");

    assert!(matches!(
        error,
        ClapError::AudioPortNoInfo {
            direction: PortDirection::Input,
            index: 0
        }
    ));
    assert_eq!(
        error.to_string(),
        "CLAP input audio port 0 returned no port info"
    );
    assert_eq!(
        entry_lifecycle(),
        ["plugin_init", "plugin_destroy", "entry_deinit"],
        "the initialised instance is destroyed once, before the entry deinits"
    );
}

#[test]
fn defect_6764_a_null_stream_write_forms_no_slice_and_refuses_a_nonzero_size() {
    let mut written: Vec<u8> = Vec::new();
    let ostream = clap_ostream {
        ctx: &mut written as *mut Vec<u8> as *mut c_void,
        write: Some(ostream_write),
    };

    // SAFETY: `ostream` is a live stream whose `ctx` is `written`; a null buffer is
    // exactly the plugin input under test.
    let empty = unsafe { ostream_write(&ostream, ptr::null(), 0) };
    // SAFETY: as above.
    let refused = unsafe { ostream_write(&ostream, ptr::null(), 3) };

    assert_eq!(
        (empty, refused),
        (0, -1),
        "zero bytes write nothing; a null buffer claiming bytes is an error"
    );
    assert!(written.is_empty(), "no byte may be read from a null buffer");
}

#[test]
fn defect_6764_a_null_stream_read_forms_no_slice_and_refuses_a_nonzero_size() {
    let mut cursor = StreamCursor {
        data: vec![1, 2, 3],
        pos: 0,
    };
    let istream = clap_istream {
        ctx: &mut cursor as *mut StreamCursor as *mut c_void,
        read: Some(istream_read),
    };

    // SAFETY: `istream` is a live stream whose `ctx` is `cursor`; a null buffer is
    // exactly the plugin input under test.
    let empty = unsafe { istream_read(&istream, ptr::null_mut(), 0) };
    // SAFETY: as above.
    let refused = unsafe { istream_read(&istream, ptr::null_mut(), 3) };

    assert_eq!(
        (empty, refused),
        (0, -1),
        "zero bytes read nothing; a null destination claiming room is an error"
    );
    assert_eq!(cursor.pos, 0, "a refused read consumes no state bytes");
}

#[test]
fn sibling_instances_sharing_a_module_defer_entry_deinit_until_the_last_drops() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let shared_module =
        unsafe { ClapModule::from_initialized_entry_for_test(&raw const RECORDING_ENTRY) };

    // SAFETY: `shared_module` wraps the static initialized fake entry.
    let first = unsafe {
        ClapWrapper::load_from_module(
            Arc::clone(&shared_module),
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .expect("the first sibling loads");
    // SAFETY: as above — both siblings share the same `Arc<ClapModule>`.
    let second = unsafe {
        ClapWrapper::load_from_module(
            shared_module,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .expect("the second sibling loads");

    drop(first);
    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "plugin_activate",
            "plugin_init",
            "plugin_activate",
            "plugin_deactivate",
            "plugin_destroy",
        ],
        "dropping one sibling must deactivate and destroy only that instance — \
             clap_entry.deinit must NOT run while another sibling still holds the module"
    );

    drop(second);
    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "plugin_activate",
            "plugin_init",
            "plugin_activate",
            "plugin_deactivate",
            "plugin_destroy",
            "plugin_deactivate",
            "plugin_destroy",
            "entry_deinit",
        ],
        "dropping the final sibling destroys it first, then runs clap_entry.deinit once"
    );
}

#[test]
fn a_failed_sibling_load_destroys_only_its_half_built_instance_and_keeps_the_module_alive() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry live for the process.
    let shared_module =
        unsafe { ClapModule::from_initialized_entry_for_test(&raw const RENDER_ENTRY) };

    // SAFETY: `shared_module` wraps the initialized fake entry.
    let live = unsafe {
        ClapWrapper::load_from_module(
            Arc::clone(&shared_module),
            RENDER_ACCEPTING_PLUGIN_ID,
            48_000.0,
            ProcessMode::Realtime,
        )
    }
    .expect("the live sibling loads");

    // SAFETY: as above — sibling load fails in `clap.render.set`.
    let refused = unsafe {
        ClapWrapper::load_from_module(
            shared_module,
            RENDER_REFUSING_PLUGIN_ID,
            48_000.0,
            ProcessMode::Offline,
        )
    }
    .err()
    .expect("offline refusal must fail the second sibling load");
    assert!(matches!(refused, ClapError::OfflineRefused { .. }));

    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "plugin_activate",
            "plugin_init",
            "render_set_refused",
            "plugin_destroy",
        ],
        "the failed sibling is destroyed without calling entry_deinit while a live sibling remains"
    );

    drop(live);
    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "plugin_activate",
            "plugin_init",
            "render_set_refused",
            "plugin_destroy",
            "plugin_deactivate",
            "plugin_destroy",
            "entry_deinit",
        ]
    );
}

// ── Offline construction through clap.render ────────────────────────

#[test]
fn an_offline_load_sets_offline_rendering_before_activating() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    let wrapper = load_render_fake(RENDER_ACCEPTING_PLUGIN_ID, ProcessMode::Offline)
        .expect("a plugin accepting offline rendering loads offline");

    assert_eq!(
        entry_lifecycle(),
        ["plugin_init", "render_set_offline", "plugin_activate"],
        "clap.render's mode is a [main-thread & !active] call, so it precedes activation"
    );
    drop(wrapper);
}

#[test]
fn a_realtime_load_never_tells_the_plugin_a_render_mode() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    let wrapper = load_render_fake(RENDER_ACCEPTING_PLUGIN_ID, ProcessMode::Realtime)
        .expect("the plugin loads realtime");

    assert_eq!(entry_lifecycle(), ["plugin_init", "plugin_activate"]);
    drop(wrapper);
}

#[test]
fn a_plugin_refusing_offline_rendering_is_refused_by_name_and_torn_down() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    let error = load_render_fake(RENDER_REFUSING_PLUGIN_ID, ProcessMode::Offline)
        .err()
        .expect("a plugin whose render.set refuses offline must not load offline");

    assert!(matches!(&error, ClapError::OfflineRefused { .. }));
    assert_eq!(
        error.to_string(),
        format!("[CLAP] '{RENDER_REFUSING_PLUGIN_ID}' refused to render offline")
    );
    assert_eq!(
        entry_lifecycle(),
        [
            "plugin_init",
            "render_set_refused",
            "plugin_destroy",
            "entry_deinit"
        ],
        "the refused instance is destroyed unactivated and its entry still deinits"
    );
}

#[test]
fn a_plugin_without_clap_render_loads_offline_unchanged() {
    let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
    clear_entry_lifecycle();

    // SAFETY: a static fake entry with no `init` to have run, live for the process.
    let wrapper = unsafe {
        ClapWrapper::load_initialized_entry(
            &raw const RECORDING_ENTRY,
            LIFECYCLE_PLUGIN_ID,
            48_000.0,
            ProcessMode::Offline,
        )
    }
    .expect("a plugin that does not distinguish modes loads offline");

    assert!(wrapper.is_activated());
    assert_eq!(entry_lifecycle(), ["plugin_init", "plugin_activate"]);
}

// ── Construction exits and the editor pump (#6736) ──────────────────
//
// Every way a load can fail once an instance exists, and the success path
// for contrast. Each row's fake records its lifecycle calls and the thread
// `destroy` ran on, and keeps a weak handle on the instance's run loop:
// once the load has returned an error, nothing — the pump least of all —
// may still hold it.

#[cfg(unix)]
mod construction_exits {
    use super::*;
    use crate::clap_run_loop::ClapRunLoop;
    use crate::editor_run_loop::{is_pumped, ServicedRunLoop};
    use std::sync::{Mutex, Weak};
    use std::thread::ThreadId;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Exit {
        Loads,
        InitFails,
        PortsUnreadable,
        RequiresRealtime,
        RefusesOffline,
    }

    static EXIT: Mutex<Exit> = Mutex::new(Exit::Loads);
    static RUN_LOOP: Mutex<Option<Weak<ClapRunLoop>>> = Mutex::new(None);
    static DESTROYED_ON: Mutex<Option<ThreadId>> = Mutex::new(None);
    /// Whether the instance was still in the editor pump when `destroy` ran.
    static PUMPED_AT_DESTROY: Mutex<Option<bool>> = Mutex::new(None);

    fn exit() -> Exit {
        *EXIT.lock().unwrap()
    }

    /// Keep a weak handle on the run loop of the instance being initialised,
    /// reached the way a plugin reaches its host: through `host_data`.
    unsafe extern "C" fn observing_init(plugin: *const clap_plugin) -> bool {
        record_lifecycle_call("plugin_init");
        // SAFETY: `plugin` is the fake `observing_create_plugin` built, whose
        // `plugin_data` is the live host the factory was handed.
        let host = unsafe { (*plugin).plugin_data } as *const clap_host;
        // SAFETY: the host the wrapper built, whose `host_data` is its pinned state.
        let state = unsafe { (*host).host_data } as *const HostCallbackState;
        // SAFETY: as above; the state outlives the instance.
        let run_loop = unsafe { &*state }.run_loop();
        run_loop.register_timer(10);
        *RUN_LOOP.lock().unwrap() = Some(Arc::downgrade(run_loop));
        exit() != Exit::InitFails
    }

    unsafe extern "C" fn observing_destroy(plugin: *const clap_plugin) {
        *DESTROYED_ON.lock().unwrap() = Some(std::thread::current().id());
        let pumped = observed_run_loop().is_some_and(|run_loop| {
            let run_loop: Arc<dyn ServicedRunLoop> = run_loop;
            is_pumped(&run_loop)
        });
        *PUMPED_AT_DESTROY.lock().unwrap() = Some(pumped);
        // SAFETY: the instance the host is destroying, from `Box::into_raw`.
        unsafe { recording_plugin_destroy(plugin) };
    }

    unsafe extern "C" fn hard_realtime(_plugin: *const clap_plugin) -> bool {
        true
    }

    static HARD_REALTIME_RENDER: clap_plugin_render = clap_plugin_render {
        has_hard_realtime_requirement: Some(hard_realtime),
        set: Some(render_set_accepting),
    };

    unsafe extern "C" fn observing_get_extension(
        _plugin: *const clap_plugin,
        id: *const i8,
    ) -> *const c_void {
        // SAFETY: the host passes a NUL-terminated extension id.
        let id = unsafe { CStr::from_ptr(id) };
        match exit() {
            Exit::PortsUnreadable if id == CLAP_EXT_AUDIO_PORTS => {
                &raw const UNREADABLE_AUDIO_PORTS as *const c_void
            }
            Exit::RequiresRealtime if id == CLAP_EXT_RENDER => {
                &raw const HARD_REALTIME_RENDER as *const c_void
            }
            Exit::RefusesOffline if id == CLAP_EXT_RENDER => {
                &raw const REFUSING_RENDER as *const c_void
            }
            _ => ptr::null(),
        }
    }

    unsafe extern "C" fn observing_create_plugin(
        _factory: *const clap_plugin_factory,
        host: *const clap_host,
        _plugin_id: *const i8,
    ) -> *const clap_plugin {
        Box::into_raw(Box::new(clap_plugin {
            desc: ptr::null(),
            plugin_data: host.cast_mut().cast(),
            init: Some(observing_init),
            destroy: Some(observing_destroy),
            activate: Some(recording_plugin_activate),
            deactivate: Some(recording_plugin_deactivate),
            start_processing: None,
            stop_processing: None,
            reset: None,
            process: None,
            get_extension: Some(observing_get_extension),
            on_main_thread: None,
        }))
    }

    static OBSERVING_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: None,
        get_plugin_descriptor: None,
        create_plugin: Some(observing_create_plugin),
    };

    unsafe extern "C" fn observing_get_factory(_factory_id: *const i8) -> *const c_void {
        &raw const OBSERVING_FACTORY as *const c_void
    }

    static OBSERVING_ENTRY: clap_plugin_entry = clap_plugin_entry {
        clap_version: CLAP_VERSION,
        init: None,
        deinit: Some(recording_entry_deinit),
        get_factory: Some(observing_get_factory),
    };

    fn load(row: Exit, mode: ProcessMode) -> Result<ClapWrapper, ClapError> {
        *EXIT.lock().unwrap() = row;
        *RUN_LOOP.lock().unwrap() = None;
        *DESTROYED_ON.lock().unwrap() = None;
        *PUMPED_AT_DESTROY.lock().unwrap() = None;
        clear_entry_lifecycle();
        // SAFETY: a static fake entry with no `init` to have run, live for the process.
        unsafe {
            ClapWrapper::load_initialized_entry(
                &raw const OBSERVING_ENTRY,
                LIFECYCLE_PLUGIN_ID,
                48_000.0,
                mode,
            )
        }
    }

    fn observed_run_loop() -> Option<Arc<ClapRunLoop>> {
        RUN_LOOP.lock().unwrap().as_ref().and_then(Weak::upgrade)
    }

    #[test]
    fn every_failure_exit_destroys_before_deinit_on_the_loading_thread_and_leaves_no_pump_entry() {
        let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
        let rows: [(Exit, ProcessMode, &[&str]); 4] = [
            (
                Exit::InitFails,
                ProcessMode::Realtime,
                &["plugin_init", "plugin_destroy", "entry_deinit"],
            ),
            (
                Exit::PortsUnreadable,
                ProcessMode::Realtime,
                &["plugin_init", "plugin_destroy", "entry_deinit"],
            ),
            (
                Exit::RequiresRealtime,
                ProcessMode::Offline,
                &["plugin_init", "plugin_destroy", "entry_deinit"],
            ),
            (
                Exit::RefusesOffline,
                ProcessMode::Offline,
                &[
                    "plugin_init",
                    "render_set_refused",
                    "plugin_destroy",
                    "entry_deinit",
                ],
            ),
        ];

        for (row, mode, lifecycle) in rows {
            let error = load(row, mode).err();
            let error = error.unwrap_or_else(|| panic!("{row:?} must not load"));
            let expected_error = match row {
                Exit::InitFails => matches!(error, ClapError::PluginInitFailed),
                Exit::PortsUnreadable => matches!(error, ClapError::AudioPortNoInfo { .. }),
                Exit::RequiresRealtime => matches!(error, ClapError::RequiresRealtime { .. }),
                Exit::RefusesOffline => matches!(error, ClapError::OfflineRefused { .. }),
                Exit::Loads => false,
            };
            assert!(expected_error, "{row:?} failed as {error}");
            assert_eq!(entry_lifecycle(), lifecycle, "{row:?}");
            assert_eq!(
                *DESTROYED_ON.lock().unwrap(),
                Some(std::thread::current().id()),
                "{row:?} destroys on the thread that loaded it"
            );
            assert_eq!(
                *PUMPED_AT_DESTROY.lock().unwrap(),
                Some(false),
                "{row:?} never joined the pump"
            );
            assert!(
                RUN_LOOP.lock().unwrap().is_some(),
                "{row:?} reached init, so it had a run loop to leave behind"
            );
            assert!(
                observed_run_loop().is_none(),
                "{row:?} left its run loop alive — the pump still holds it"
            );
        }
    }

    #[test]
    fn a_loaded_instance_is_pumped_until_its_drop_and_then_released() {
        let _guard = ENTRY_LIFECYCLE_LOCK.lock().unwrap();
        let wrapper = load(Exit::Loads, ProcessMode::Realtime).expect("the fake loads");

        let run_loop: Arc<dyn ServicedRunLoop> =
            observed_run_loop().expect("a live instance keeps its run loop");
        assert!(
            is_pumped(&run_loop),
            "a constructed instance joins the pump"
        );
        drop(run_loop);

        drop(wrapper);
        assert_eq!(
            *PUMPED_AT_DESTROY.lock().unwrap(),
            Some(false),
            "the instance leaves the pump before it is destroyed"
        );
        assert_eq!(
            entry_lifecycle(),
            [
                "plugin_init",
                "plugin_activate",
                "plugin_deactivate",
                "plugin_destroy",
                "entry_deinit",
            ]
        );
        assert!(
            observed_run_loop().is_none(),
            "a dropped instance leaves the pump"
        );
    }
}
