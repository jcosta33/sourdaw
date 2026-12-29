//! Shared Crumbs test fixtures: the native instance harness and its recording
//! events, plus the ring helpers the behavior modules drive.

use super::*;

use std::sync::Condvar;
use std::time::{Duration, Instant};

pub(super) type CompletionObserver = Box<dyn FnOnce() + Send>;

#[derive(Default)]
pub(super) struct LifecycleEvents {
    values: Mutex<Vec<serde_json::Value>>,
    changed: Condvar,
    pub(super) reenter: Mutex<Option<(Weak<CrumbsState>, Weak<AppState>)>>,
    pub(super) on_completed: Mutex<Option<(String, CompletionObserver)>>,
}
impl EventSink for LifecycleEvents {
    fn emit_json(&self, event: &str, value: serde_json::Value) {
        if event != "crumbs-recording-state" {
            return;
        }
        if let Some((state, app)) = self.reenter.lock().unwrap().as_ref() {
            let state = state.upgrade().unwrap();
            let app = app.upgrade().unwrap();
            assert!(
                state.instances.try_lock().is_ok(),
                "events must release instances"
            );
            assert!(app.engine.try_lock().is_ok(), "events must release engine");
            assert!(app.graph.try_lock().is_ok(), "events must release graph");
            let id = value["instance_id"].as_str().unwrap().to_string();
            assert!(crate::block_on_test(get_crumbs_recording_state(id, &state)).is_ok());
        }
        if value["phase"] == "completed" {
            let observer = self
                .on_completed
                .lock()
                .unwrap()
                .take_if(|(token, _)| value["take_id"] == token.as_str());
            if let Some((_, observer)) = observer {
                observer();
            }
        }
        self.values.lock().unwrap().push(value);
        self.changed.notify_all();
    }
}
impl LifecycleEvents {
    pub(super) fn wait(&self, token: &str, phase: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut values = self.values.lock().unwrap();
        loop {
            if values
                .iter()
                .any(|value| value["take_id"] == token && value["phase"] == phase)
            {
                return;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "missing {phase} for {token}; observed {values:?}"
            );
            values = self.changed.wait_timeout(values, remaining).unwrap().0;
        }
    }
}
pub(super) struct NativeFixture {
    pub(super) state: Arc<CrumbsState>,
    pub(super) app: Arc<AppState>,
    pub(super) driver: daw_engine::CaptureLifecycleDriver,
    pub(super) events: Arc<LifecycleEvents>,
}
impl NativeFixture {
    pub(super) fn new(refuse: bool) -> Self {
        let (engine, driver) = daw_engine::capture_lifecycle_fixture(64, refuse).unwrap();
        let app = Arc::new(AppState::default());
        *app.engine.lock().unwrap() = Some(engine);
        let mut fixture = Self {
            state: Arc::new(CrumbsState::default()),
            app,
            driver,
            events: Arc::new(LifecycleEvents::default()),
        };
        fixture.create("sampler");
        fixture
    }
    pub(super) fn create(&mut self, id: &str) {
        crate::block_on_test(create_crumbs(id.into(), &self.state, &self.app)).unwrap();
        crate::block_on_test(set_crumbs_mode(id.into(), "record".into(), &self.state)).unwrap();
        self.driver.render(128).unwrap();
    }
    pub(super) fn arm(&self, id: &str, threshold: f32, duration: f32) -> String {
        self.arm_pad(id, threshold, 0, duration)
    }
    pub(super) fn arm_pad(
        &self,
        id: &str,
        threshold: f32,
        target_pad: u8,
        duration: f32,
    ) -> String {
        crate::block_on_test(arm_recording(
            ArmRecordingRequest {
                instance_id: id.into(),
                threshold,
                target_pad,
                max_duration_secs: duration,
                expected_incarnation: self.snapshot(id).instance_incarnation,
            },
            &self.state,
            &self.app,
            self.events.clone(),
        ))
        .unwrap()
        .take_id
    }
    pub(super) fn snapshot(&self, id: &str) -> CrumbsRecordingSnapshot {
        crate::block_on_test(get_crumbs_recording_state(id.into(), &self.state)).unwrap()
    }
    pub(super) fn period(&self, id: &str) -> daw_engine::CapturePeriodObservation {
        self.state
            .instances
            .lock()
            .unwrap()
            .get(id)
            .unwrap()
            .recording()
            .take
            .as_ref()
            .unwrap()
            .period
            .get()
            .unwrap()
            .clone()
    }
    pub(super) fn feed(&mut self, value: f32) {
        self.driver.service_owner_commands();
        let mut input = [0.0f32; 1024];
        for frame in input.as_chunks_mut::<2>().0 {
            frame[0] = value;
            frame[1] = value / 2.0;
        }
        for _ in 0..4 {
            self.driver.deliver_input(&input, 2).unwrap();
        }
        self.driver.render(128).unwrap();
    }
    pub(super) fn stop(&mut self, id: &str, token: &str) {
        crate::block_on_test(stop_recording(id.into(), token.into(), &self.state)).unwrap();
        self.driver.render(128).unwrap();
    }
}

pub(super) struct EngineCommands(pub(super) rtrb::Consumer<NativeCrumbsCommand>);
impl EngineCommands {
    pub(super) fn pop(&mut self) -> Result<CrumbsCommand, ()> {
        match self.0.pop() {
            Ok(NativeCrumbsCommand::Engine(command)) => Ok(command),
            _ => Err(()),
        }
    }
}

/// Build the command-side instance pieces exactly as create_crumbs
/// wires them, plus the slot-side ring endpoints so a test can simulate
/// the audio thread handing a commit off.
pub(super) fn instance_with_rings() -> (
    CrumbsInstanceData,
    Producer<PendingRecordingCommit>,
    rtrb::Consumer<RecordBufferPair>,
    EngineCommands,
) {
    let (command_tx, cmd_rx) = rtrb::RingBuffer::new(8);
    let (commit_tx, commit_rx) = rtrb::RingBuffer::new(2);
    let (recycle_tx, recycle_rx) = rtrb::RingBuffer::new(2);
    let (_retired_tx, retired_take_rx) = rtrb::RingBuffer::new(2);
    let instance = CrumbsInstanceData {
        samples: HashMap::new(),
        metering: Arc::new(CrumbsMetering::default()),
        engine_slot: CrumbsEngineSlot::Attached {
            plugin_id: 0,
            ends: CrumbsInstanceEnds {
                command_tx: CrumbsCommandSender::new(command_tx),
                commit_rx,
                recycle_tx,
                retired_take_rx,
                lifetime: Arc::new(CrumbsSlotLifetime::default()),
                recording: CrumbsRecordingState::default(),
                pending_recycle: None,
            },
        },
        next_sample_id: 1,
        pending_mirror: Vec::new(),
    };
    (instance, commit_tx, recycle_rx, EngineCommands(cmd_rx))
}

/// Saturate an attached instance's command ring, as a test that needs a
/// refused push does.
pub(super) fn fill_command_ring(instance: &mut CrumbsInstanceData) {
    while instance.send(CrumbsCommand::AllNotesOff).is_ok() {}
}

/// Whether the instance is still waiting for an engine to attach to.
pub(super) fn slot_is_dormant(state: &CrumbsState, instance_id: &str) -> bool {
    let instances = state
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    let instance = instances
        .get(instance_id)
        .unwrap_or_else(|| panic!("instance '{instance_id}' should own a map entry"));
    matches!(instance.engine_slot, CrumbsEngineSlot::Dormant(_))
}

/// The engine id an attached instance owns. A dormant one owns none, so
/// asking is the assertion.
pub(super) fn attached_plugin_id(state: &CrumbsState, instance_id: &str) -> usize {
    let instances = state
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    let instance = instances
        .get(instance_id)
        .unwrap_or_else(|| panic!("instance '{instance_id}' should own a map entry"));
    match instance.engine_slot {
        CrumbsEngineSlot::Attached { plugin_id, .. } => plugin_id,
        CrumbsEngineSlot::Dormant(_) => {
            panic!("instance '{instance_id}' should be attached to the engine")
        }
    }
}

/// Pop the fence and persistent detached slot one successful create queues,
/// returning the engine plugin id. Input belongs to a later accepted take.
pub(super) fn pop_create_commands(command_rx: &mut rtrb::Consumer<GraphCommand>) -> usize {
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 1 })
    ));
    match command_rx.pop() {
        Ok(GraphCommand::AddHostedPlugin(id, _, _)) => id,
        _ => panic!("create publishes one persistent detached sampler"),
    }
}

pub(super) fn splice_sampler_strip(f: &mut NativeFixture, id: &str) {
    crate::block_on_test(crate::commands::graph::apply_graph_commands(
        serde_json::json!({
            "schemaVersion": 1,
            "commands": [{
                "kind": "create-track-strip",
                "trackId": "pads",
                "name": "Pads",
                "state": { "gain": 1.0, "pan": 0, "muted": false,
                           "soloGated": false, "vcaMultiplier": 1 },
                "devices": [
                    { "id": id, "name": "Crumbs", "type": "builtin-crumbs",
                      "bypassed": false, "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            }]
        }),
        &f.app,
        &f.state,
    ))
    .expect("strip splice succeeds");
    f.driver.render(128).unwrap();
}

pub(super) fn audition_pad_left_peak(f: &mut NativeFixture, id: &str, pad: u8) -> f32 {
    let audition_id =
        crate::block_on_test(crumbs_pad_audition_on(id.into(), 36 + pad, 100, &f.state)).unwrap();
    let _block1 = f.driver.render_pcm(128).unwrap();
    let block2 = f.driver.render_pcm(128).unwrap();
    let peak = block2
        .as_chunks::<2>()
        .0
        .iter()
        .fold(0.0f32, |acc, frame| acc.max(frame[0].abs()));
    crate::block_on_test(crumbs_pad_audition_off(id.into(), audition_id, &f.state)).unwrap();
    for _ in 0..8 {
        f.driver.render(128).unwrap();
    }
    peak
}
