//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

pub(crate) const SECOND_INSTANCE: &str = "fx-live-second";

/// A second engine-attached instance of the processing class, under its own
/// instance and engine plugin ids, and the device that names it.
pub(crate) fn attach_second_live_fx(fx: &InstalledFx, state: &AppState) -> Value {
    let format = Format::Clap;
    let descriptor = processing_class(format);
    state.engine_plugins.lock().expect("engine plugins").insert(
        SECOND_INSTANCE.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: ENGINE_PLUGIN_ID + 7,
            runtime: Arc::new(SharedHostedPlugin::new(live_runtime(
                fx,
                format,
                &descriptor,
            ))),
            name: "Sourdaw Harness Fx".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: fx.load_resolution(format, &descriptor),
        },
    );
    json!({ "id": "d-fx-second", "name": "Harness Fx", "type": "plugin", "bypassed": false,
            "parameterValues": {}, "externalPluginId": "com.sourdaw.harness-fx",
            "externalInstanceId": SECOND_INSTANCE })
}

// ── The live instance ───────────────────────────────────────────────────

/// A live, realtime instance at the live rate, whose Gain the user moved to
/// `LIVE_GAIN` after the load — delivered through its process path, the way
/// a knob reaches a running plugin.
pub(crate) fn live_runtime(fx: &InstalledFx, format: Format, descriptor_id: &str) -> HostedRuntime {
    let mut runtime: HostedRuntime = match format {
        Format::Clap => ClapWrapper::new(
            fx.clap_path.to_str().expect("utf8"),
            descriptor_id,
            LIVE_RATE,
        )
        .expect("the live CLAP instance loads")
        .into(),
        Format::Vst3 => Vst3Wrapper::new(&fx.vst3_bundle, descriptor_id, LIVE_RATE)
            .expect("the live VST3 instance loads")
            .into(),
    };
    let silence = [0.0f32; 64];
    let (mut left, mut right) = ([0.0f32; 64], [0.0f32; 64]);
    let inputs: [&[f32]; 2] = [&silence, &silence];
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];
    HostedPluginRuntime::process_with_parameter_updates(
        &mut runtime,
        &inputs,
        &mut outputs,
        64,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM_ID,
            value: LIVE_GAIN,
            sample_offset: 0,
        }],
    );
    runtime
}

/// Record `runtime` as an engine-attached instance, the way a load does.
pub(crate) fn attach(
    state: &AppState,
    runtime: HostedRuntime,
    load_resolution: VettedRegistryEntry,
    chain_kind: DeviceKind,
) -> Arc<SharedHostedPlugin> {
    let shared = Arc::new(SharedHostedPlugin::new(runtime));
    record_engine_instance(
        state,
        Arc::clone(&shared),
        load_resolution,
        chain_kind,
        ENGINE_PLUGIN_ID,
    );
    shared
}

/// Record `shared` under the instance id, replacing any record already there.
pub(crate) fn record_engine_instance(
    state: &AppState,
    shared: Arc<SharedHostedPlugin>,
    load_resolution: VettedRegistryEntry,
    chain_kind: DeviceKind,
    engine_plugin_id: usize,
) {
    state.engine_plugins.lock().expect("engine plugins").insert(
        INSTANCE.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id,
            runtime: shared,
            name: "Sourdaw Harness Fx".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind,
            parameter_events: None,
            load_resolution,
        },
    );
}

/// The descriptor id of the class that processes every block.
pub(crate) fn processing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_CLASS_ID),
    }
}

/// The descriptor id of the class that fails one process call.
pub(crate) fn failing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_PROCESS_ERROR_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_PROCESS_ERROR_CLASS_ID),
    }
}

/// The descriptor id of the class that refuses to start processing.
pub(crate) fn start_refusing_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_START_REFUSED_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_START_REFUSED_CLASS_ID),
    }
}

/// The descriptor id of the class that sounds the notes it is sent.
pub(crate) fn instrument_class(format: Format) -> String {
    match format {
        Format::Clap => CLAP_INSTRUMENT_PLUGIN_ID.to_string(),
        Format::Vst3 => format_class_id(&VST3_INSTRUMENT_CLASS_ID),
    }
}

/// An engine holding one live instance of the instrument class, attached as a
/// generator, with Gain at `LIVE_GAIN`.
pub(crate) fn state_with_live_instrument(
    fx: &InstalledFx,
    format: Format,
) -> (AppState, Arc<SharedHostedPlugin>) {
    let state = AppState::default();
    let descriptor = instrument_class(format);
    let live = attach(
        &state,
        live_runtime(fx, format, &descriptor),
        fx.instrument_resolution(format, &descriptor),
        DeviceKind::Generator,
    );
    register_material(&state);
    (state, live)
}

pub(crate) fn state_with_live_fx(
    fx: &InstalledFx,
    format: Format,
) -> (AppState, Arc<SharedHostedPlugin>) {
    state_with_live_class(fx, format, &processing_class(format))
}

pub(crate) fn state_with_live_class(
    fx: &InstalledFx,
    format: Format,
    descriptor: &str,
) -> (AppState, Arc<SharedHostedPlugin>) {
    let state = AppState::default();
    let live = attach(
        &state,
        live_runtime(fx, format, descriptor),
        fx.load_resolution(format, descriptor),
        DeviceKind::Effect,
    );
    register_material(&state);
    (state, live)
}

pub(crate) fn recorded(chunk: &[u8], format: Format) -> RecordedState {
    let component = match format {
        Format::Clap => chunk.to_vec(),
        Format::Vst3 => decode_vst3_container(chunk).expect("a VST3 container").0,
    };
    decode(&component).expect("the chunk is the fixture's own")
}

// ── Batches ─────────────────────────────────────────────────────────────

/// Material at the export rate, so a clip plays it sample for sample.
pub(crate) fn register_material(state: &AppState) {
    let mut impulse = vec![0.0f32; 4];
    impulse[0] = 1.0;
    let mut samples = state.timeline_samples.lock().expect("samples");
    samples.insert(
        "impulse".to_string(),
        TimelineSample {
            left: impulse.clone().into(),
            right: impulse.into(),
            sample_rate: EXPORT_RATE as f32,
        },
    );
    samples.insert(
        "dc".to_string(),
        TimelineSample {
            left: vec![0.5f32; FRAMES].into(),
            right: vec![0.5f32; FRAMES].into(),
            sample_rate: EXPORT_RATE as f32,
        },
    );
}

thread_local! {
    /// What each offline instance's state read and activation rate said just
    /// before its render.
    pub(crate) static OFFLINE_STATE: RefCell<Vec<(Vec<u8>, f64)>> = const { RefCell::new(Vec::new()) };
}

/// What a test watches on every offline instance its render builds.
#[derive(Clone, Default)]
pub(crate) struct OfflineInstanceWatch {
    pub(crate) gates: Arc<Mutex<Vec<Arc<ProcessingGate>>>>,
    pub(crate) teardown_threads: Arc<Mutex<Vec<ThreadId>>>,
}

impl OfflineInstanceWatch {
    /// The `after_build` seam that watches every built instance, then runs
    /// `then` over them.
    pub(crate) fn after_build(&self, then: Option<fn(&[Arc<SharedHostedPlugin>])>) -> AfterBuild {
        let gates = Arc::clone(&self.gates);
        let teardown_threads = Arc::clone(&self.teardown_threads);
        Box::new(move |runtimes: &[Arc<SharedHostedPlugin>]| {
            gates
                .lock()
                .expect("gates")
                .extend(runtimes.iter().map(|runtime| runtime.processing_gate()));
            for runtime in runtimes {
                runtime.witness_teardown(Arc::clone(&teardown_threads));
            }
            if let Some(then) = then {
                then(runtimes);
            }
        })
    }

    /// Every watched instance left its processing state on the render thread,
    /// after its last block — not forced out of it by its own teardown.
    pub(crate) fn assert_every_instance_left_processing(&self) {
        let gates = self.gates.lock().expect("gates");
        assert!(!gates.is_empty(), "the render built an offline instance");
        for gate in gates.iter() {
            assert!(
                gate.has_stopped(),
                "the offline instance stopped processing"
            );
            assert_eq!(
                gate.off_audio_thread_stops(),
                0,
                "the render thread left processing; teardown did not have to force it"
            );
        }
    }

    /// Every watched instance was torn down, and on the UI thread.
    pub(crate) fn assert_every_instance_torn_down_on(&self, ui: &RecordingUiThread) {
        let built = self.gates.lock().expect("gates").len();
        let teardown_threads = self.teardown_threads.lock().expect("teardown threads");
        assert_eq!(
            *teardown_threads,
            vec![ui.thread_id; built],
            "every offline instance is torn down, on the UI thread"
        );
    }
}

pub(crate) fn record_offline_state(runtimes: &[Arc<SharedHostedPlugin>]) {
    for runtime in runtimes {
        let chunk = runtime
            .get_state_after_pending_parameters_drain(Duration::from_secs(2))
            .expect("the offline instance gives its state");
        let rate = runtime
            .with_control(Duration::from_secs(2), |plugin| {
                Ok::<_, String>(plugin.activation_sample_rate())
            })
            .expect("the offline instance answers");
        OFFLINE_STATE.with(|states| states.borrow_mut().push((chunk, rate)));
    }
}
