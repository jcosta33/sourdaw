use super::plugin_records::{
    EnginePluginControlError, EnginePluginInstanceData, PluginInstanceData, PluginRegistryEntry,
    PluginWindowRecords,
};
use super::store_access::{
    claimed_unless_the_ui_thread_would_park, locked_or_poisoned, take_store_values,
};
use super::timeline_pool::TimelineSamplePool;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::runtime_scope::RuntimeScopeRefusal;
use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_engine::EngineHandle;
use daw_plugin_host::HostedRuntime;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

pub struct AppState {
    /// Native audio engine handle (audio-owner thread + lock-free scheduler).
    /// None until the first `apply_graph_commands` batch lazily starts it.
    /// Declared before engine-owned runtime maps so app teardown drops the
    /// stream before active CLAP runtimes.
    pub engine: Arc<Mutex<Option<EngineHandle>>>,
    /// Active plugin instances keyed by instance_id.
    pub plugins: Arc<Mutex<HashMap<String, PluginInstanceData>>>,
    /// Engine-owned plugin instances keyed by UI/runtime instance_id.
    pub engine_plugins: Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>,
    /// Registry mapping plugin_id → (file_path, clap_plugin_id).
    /// Populated by scan_plugins so load_plugin can find the library.
    pub plugin_registry: Arc<Mutex<HashMap<String, PluginRegistryEntry>>>,
    /// Open plugin GUI windows and the teardown handshake that holds a losing
    /// OS-close report behind the claiming reopen's teardown, keyed by
    /// instance id. One mutex, because claiming a record and registering the
    /// teardown that claim owes are a single step — see
    /// [`PluginWindowRecords`].
    pub plugin_windows: Arc<Mutex<PluginWindowRecords>>,
    /// Retired engine-owned runtimes kept alive after scheduler removal is
    /// queued so the render callback never final-drops a hosted plugin. Declared
    /// after `engine` so app teardown drops the stream before these runtimes.
    ///
    /// Entries leave only through `sweep_retired_engine_plugins`, and only once
    /// the scheduler has released its own `Arc` — see that method for the
    /// invariant.
    pub retired_engine_plugins: Arc<Mutex<Vec<Arc<SharedHostedPlugin>>>>,
    /// Runtimes a sweep has taken out of `retired_engine_plugins` whose release
    /// on the UI thread has not finished. Nothing but a plain counter, so its
    /// position among the fields reorders no teardown.
    ///
    /// Such a runtime is in neither the vec nor any running code until the hop
    /// lands, so the quit cascade reads this alongside the vec — see
    /// [`AppState::unreclaimed_retirement_count`].
    pub retired_releases_in_flight: AtomicUsize,
    /// Decoded timeline material, keyed by the app's stable source id.
    ///
    /// This is the native realisation of `AudioGraphClipSource.sourceId`: the
    /// identity crosses the seam, the PCM is registered here once through
    /// `register_timeline_sample`, and every `schedule-clip` resolves the id
    /// against this pool. Control-side only — the audio thread receives copies
    /// already built into `TimelineClip`s.
    pub timeline_samples: Arc<Mutex<TimelineSamplePool>>,
    /// Levain sample banks, keyed by the bank key the renderer names.
    ///
    /// The sampler's counterpart to `timeline_samples`, and declared beside it
    /// for the same reason: the identity crosses the seam, the decoded PCM is
    /// registered here once through the `*_levain_bank` commands, and every
    /// Levain device a graph batch maps resolves its `sampleBankKey` against
    /// this store. Control-side only — what crosses to the audio thread is a
    /// `LevainInstance` already loaded from a committed bank.
    ///
    /// Unlike the bounded `TimelineSamplePool` beside it, this store **does not
    /// evict**. The renderer owns bank lifetime — its decoded-bank leases
    /// release when the last device using an instrument goes away — and
    /// `begin_levain_bank` and `release_levain_bank` are how that reaches here,
    /// so the store holds exactly what the renderer has staged and not
    /// released.
    pub levain_banks: Arc<Mutex<crate::commands::levain::LevainBankStore>>,
    /// The control-side registry that resolves the app's string strip, device
    /// and sample ids onto the engine's `usize` node ids, plus the strip facts
    /// (kind, VCA fold, chain occupancy) batch validation needs.
    pub graph: Arc<Mutex<crate::commands::graph::GraphRegistry>>,
    /// A stopped VST3 activation suspends live batch publication through the UI visit.
    pub(crate) detector_setup: RwLock<()>,
    /// Offline mapping sessions: probe registries `map_graph_batch` keeps
    /// across one render's applies so the renderer backend's `prior` does not
    /// re-cross the wire every batch. Control-side only, LRU-capped.
    pub graph_mapping_sessions: Arc<Mutex<crate::commands::graph::GraphMappingSessions>>,
    /// The retrospective arm the renderer last asked for: a project track
    /// strip and a channel count, or `None`.
    ///
    /// Set by `arm_retrospective_capture`, cleared by
    /// `disarm_retrospective_capture`, and nothing else writes it — in
    /// particular it survives an engine retire, because the armed ring lives
    /// inside one `EngineHandle` and dies with it while the renderer's punch
    /// stays enabled. Every graph batch applied to the live engine re-applies
    /// it (`apply_desired_retrospective_arm`), which is how an engine booted
    /// after the arm, or rebuilt after a device
    /// loss, comes up armed. Lock order: graph registry, then engine, then
    /// this — it is always the innermost of the three.
    pub retrospective_arm:
        Arc<Mutex<Option<crate::commands::engine_retrospective::DesiredRetrospectiveArm>>>,
    /// How many renderer sessions the shell has begun, one bump per session
    /// window the main process creates (and one per session-window navigation
    /// that commits — a same-window reload replaces its renderer). See
    /// [`AppState::begin_renderer_session`].
    pub session_generation: Arc<AtomicU64>,
    pub(crate) hosted_plugin_document:
        RwLock<Option<crate::host::hosted_reload::HostedPluginDocument>>,
    /// Set once by the quit cascade, after which the dormant re-attach worker
    /// takes nothing from this state. A plain flag, so its position reorders
    /// no teardown.
    pub dormant_reattach_closed: AtomicBool,
    /// The durable half of `plugin_registry`: the file a scan writes and the
    /// first plugin-touching command reads back, so a relaunched app resolves
    /// a saved project's plugins without a manual scan. Control-side only —
    /// every method on it touches the filesystem.
    pub plugin_registry_store: Arc<crate::host::plugin_registry_store::PluginRegistryStore>,
    /// The offline renders in flight, by the id their caller named, and the
    /// cancels that arrived before their render did.
    pub offline_renders: Arc<Mutex<crate::commands::offline_plugins::OfflineRenders>>,
    /// User-preferred audio output buffer size in frames (`None` = backend default).
    pub preferred_buffer_frames: Arc<Mutex<Option<usize>>>,
    /// User-preferred output device (`None` = system default output).
    pub preferred_output_device: Arc<Mutex<Option<daw_engine::RequestedAudioDevice>>>,
    /// User-preferred input device (`None` = system default input).
    pub preferred_input_device: Arc<Mutex<Option<daw_engine::RequestedAudioDevice>>>,
    /// Notice recorded when opening the preferred output device fell back to default.
    pub output_fallback_notice: Arc<Mutex<Option<daw_engine::OutputDeviceFallbackNotice>>>,
    /// User-preferred audio output sample rate in Hz (`None` = device default).
    pub preferred_sample_rate: Arc<Mutex<Option<u32>>>,
}

impl AppState {
    /// Begin a renderer session: advance the generation a retrospective arm
    /// must match and answer the new one.
    ///
    /// The shell calls this on the main process's own behalf the moment it
    /// creates a session window, and again when a session window's navigation
    /// commits — a same-window reload replaces its renderer without
    /// replacing the window. A retrospective arm is stamped with the
    /// generation current when it was issued, so a bump between its stamp and
    /// its landing proves the renderer that asked for it is gone: landing it
    /// then would write a dead session's punch back over its successor's
    /// startup disarm.
    pub fn begin_renderer_session(&self) -> u64 {
        let generation = self.session_generation.fetch_add(1, Ordering::AcqRel) + 1;
        // The replacement renderer never learns the old renderer's offline
        // render ids, so nothing it can send would wake a retained sectioned
        // worker. Cancel those sessions here: their workers wake, release
        // their renderers, plugin instances and admission slots, and the new
        // renderer can begin fresh exports under its new ids. This does not
        // close admission — that stays quit's `cancel_all`.
        locked_or_poisoned(&self.offline_renders).cancel_sessions();
        generation
    }

    /// Set the main-document witness supplied by the shell for hosted activation and restore.
    pub fn set_hosted_plugin_document(
        &self,
        document: Option<crate::commands::plugins::HostedPluginDocument>,
    ) -> Result<(), String> {
        let mut current = self
            .hosted_plugin_document
            .write()
            .map_err(|error| format!("Hosted plugin document is unavailable: {error}"))?;
        *current = document;
        Ok(())
    }

    /// The generation retrospective arms are currently stamped against.
    pub fn session_generation(&self) -> u64 {
        self.session_generation.load(Ordering::Acquire)
    }

    /// App state whose plugin registry is backed by the scan registry file in
    /// the platform's app-data directory. The production constructor.
    ///
    /// `Default` deliberately gives an in-memory store instead. A test that
    /// builds an `AppState` must not read — or rewrite — the developer's own
    /// scanned plugin database, and a default that reaches the real file would
    /// make every such test do exactly that.
    ///
    /// Refused when the runtime scope selection was: a store at the legacy
    /// location would read and rewrite the unscoped registry.
    pub fn with_persisted_plugin_registry() -> Result<Self, RuntimeScopeRefusal> {
        Ok(Self {
            plugin_registry_store: Arc::new(
                crate::host::plugin_registry_store::PluginRegistryStore::at_default_location()?,
            ),
            ..Self::default()
        })
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            hosted_plugin_document: RwLock::new(None),
            engine: Arc::new(Mutex::new(None)),
            plugins: Arc::new(Mutex::new(HashMap::new())),
            engine_plugins: Arc::new(Mutex::new(HashMap::new())),
            plugin_registry: Arc::new(Mutex::new(HashMap::new())),
            plugin_windows: Arc::new(Mutex::new(PluginWindowRecords::default())),
            retired_engine_plugins: Arc::new(Mutex::new(Vec::new())),
            retired_releases_in_flight: AtomicUsize::new(0),
            timeline_samples: Arc::new(Mutex::new(TimelineSamplePool::default())),
            levain_banks: Arc::new(Mutex::new(
                crate::commands::levain::LevainBankStore::default(),
            )),
            graph: Arc::new(Mutex::new(crate::commands::graph::GraphRegistry::default())),
            detector_setup: RwLock::new(()),
            graph_mapping_sessions: Arc::new(Mutex::new(
                crate::commands::graph::GraphMappingSessions::default(),
            )),
            retrospective_arm: Arc::new(Mutex::new(None)),
            session_generation: Arc::new(AtomicU64::new(0)),
            dormant_reattach_closed: AtomicBool::new(false),
            plugin_registry_store: Arc::new(
                crate::host::plugin_registry_store::PluginRegistryStore::in_memory_only(),
            ),
            offline_renders: Arc::new(Mutex::new(
                crate::commands::offline_plugins::OfflineRenders::default(),
            )),
            preferred_buffer_frames: Arc::new(Mutex::new(None)),
            preferred_output_device: Arc::new(Mutex::new(None)),
            preferred_input_device: Arc::new(Mutex::new(None)),
            output_fallback_notice: Arc::new(Mutex::new(None)),
            preferred_sample_rate: Arc::new(Mutex::new(None)),
        }
    }
}

/// Every live plugin instance taken out of the stores, for a caller that is
/// about to tear them down.
pub struct LivePluginInstances {
    /// Instances the command layer owns. A dormant control call may still hold
    /// a clone of one's runtime, so the caller retires them for reclamation
    /// rather than dropping them.
    pub command_owned: Vec<PluginInstanceData>,
    /// Engine-owned instances. Their runtimes are shared — the scheduler and
    /// the watcher threads hold clones — so dropping one runs the plugin's
    /// teardown only once every other clone is gone.
    pub engine_owned: Vec<EnginePluginInstanceData>,
    /// One message per store this pass could not take at all, so its instances
    /// are still in it. A store, not a name: a store that would not open cannot
    /// be read for the names it holds.
    pub left_in_a_busy_store: Vec<String>,
}

/// What the report says about command-owned instances the exit pass could not
/// reach. Their teardown did not run.
const COMMAND_OWNED_STORE_WAS_BUSY: &str =
    "Command-owned plugin instances were busy; they were not torn down";

impl AppState {
    /// The engine-owned runtime `instance_id` names.
    fn engine_plugin_runtime<E>(
        &self,
        instance_id: &str,
    ) -> Result<Arc<SharedHostedPlugin>, EnginePluginControlError<E>> {
        let engine_plugins =
            self.engine_plugins
                .lock()
                .map_err(|e| EnginePluginControlError::TableUnlockable {
                    cause: e.to_string(),
                })?;
        engine_plugins
            .get(instance_id)
            .map(|instance| Arc::clone(&instance.runtime))
            .ok_or_else(|| EnginePluginControlError::NoInstance {
                instance_id: instance_id.to_string(),
            })
    }

    pub fn with_engine_plugin_control<ResultValue, OperationError>(
        &self,
        instance_id: &str,
        operation: impl FnOnce(&mut HostedRuntime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, EnginePluginControlError<OperationError>> {
        let runtime = self.engine_plugin_runtime(instance_id)?;
        Ok(runtime.with_control(Duration::from_secs(2), operation)?)
    }

    /// The same operation, but refusing an instance whose control gate is busy
    /// rather than waiting for it.
    ///
    /// For callers that must not park: the gate's wait runs to its 10 s
    /// deadline, and a caller running on the shell's UI thread cannot afford
    /// one — the worker
    /// holding the gate may itself be waiting for that very thread, and the
    /// refusal is what breaks the cycle. See
    /// [`SharedHostedPlugin::try_with_control`](crate::host::native_bridge::SharedHostedPlugin::try_with_control).
    pub fn try_with_engine_plugin_control<ResultValue, OperationError>(
        &self,
        instance_id: &str,
        operation: impl FnOnce(&mut HostedRuntime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, EnginePluginControlError<OperationError>> {
        let runtime = self.engine_plugin_runtime(instance_id)?;
        Ok(runtime.try_with_control(Duration::from_secs(2), operation)?)
    }

    /// One editor call into an engine-owned instance on `ui`'s thread, holding
    /// the audio access seam only once the call has landed there; see
    /// [`ControlVisit::on_ui_thread`](crate::host::native_bridge::ControlVisit::on_ui_thread).
    pub fn with_engine_plugin_on_ui_thread<Ui, Produced>(
        &self,
        instance_id: &str,
        ui: &Ui,
        call: impl FnOnce(&mut HostedRuntime) -> Produced + Send + 'static,
    ) -> Result<Produced, EnginePluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Produced: Send + 'static,
    {
        let runtime = self.engine_plugin_runtime(instance_id)?;
        Ok(runtime.with_control_on_ui_thread(Duration::from_secs(2), ui, call)?)
    }

    /// [`Self::with_engine_plugin_on_ui_thread`], refusing a busy control gate
    /// rather than waiting for it, for the reason
    /// [`Self::try_with_engine_plugin_control`] gives.
    pub fn try_with_engine_plugin_on_ui_thread<Ui, Produced>(
        &self,
        instance_id: &str,
        ui: &Ui,
        call: impl FnOnce(&mut HostedRuntime) -> Produced + Send + 'static,
    ) -> Result<Produced, EnginePluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Produced: Send + 'static,
    {
        let runtime = self.engine_plugin_runtime(instance_id)?;
        Ok(runtime.try_with_control_on_ui_thread(Duration::from_secs(2), ui, call)?)
    }
}

impl AppState {
    /// Take every live plugin instance out of the stores, leaving both empty,
    /// and withdraw each engine-owned runtime's intent to process on the way
    /// out.
    ///
    /// `begin_unload` withdraws the intent to process before the caller queues
    /// the scheduler removal, the order `unload_plugin` keeps: the audio thread
    /// acts on that intent if it visits the instance first, and the wrapper's
    /// own `Drop` performs the stop off the audio thread if it does not. At exit
    /// the removal follows within microseconds, so the off-thread fallback is
    /// the expected path, not the exception — what this ordering buys is that
    /// the stop is never *missed*, whichever side gets there.
    ///
    /// The instances come back undropped. Dropping one runs the plugin's own
    /// teardown, third-party code of unbounded duration, and running that
    /// inside a store's critical section parks every other plugin command for
    /// its whole duration — the discipline `sweep_retired_runtimes` keeps for
    /// the retirement vec.
    ///
    /// `ui` is here because this pass runs on the shell's UI thread at exit, and
    /// a store holder waiting on that thread would be a deadlock the shell only
    /// leaves through its force-exit, which kills every plugin mid-flight — so
    /// the command-owned store is claimed without parking (see
    /// `claimed_unless_the_ui_thread_would_park`), and a store that will not
    /// open is reported instead of waited for.
    ///
    /// The engine-owned store is taken outright: nothing holds it across an
    /// editor call, so no holder of it is waiting on the thread this pass runs
    /// on.
    pub fn take_live_plugin_instances<Ui: UiThread + ?Sized>(
        &self,
        ui: &Ui,
    ) -> LivePluginInstances {
        let engine_owned = {
            let mut engine_plugins = locked_or_poisoned(&self.engine_plugins);
            for instance in engine_plugins.values() {
                instance.runtime.begin_unload();
            }
            take_store_values(&mut engine_plugins)
        };

        let Some(mut plugins) = claimed_unless_the_ui_thread_would_park(&self.plugins, ui) else {
            return LivePluginInstances {
                command_owned: Vec::new(),
                engine_owned,
                left_in_a_busy_store: vec![COMMAND_OWNED_STORE_WAS_BUSY.to_string()],
            };
        };

        for instance in plugins.values() {
            instance.plugin.begin_unload();
        }
        LivePluginInstances {
            command_owned: take_store_values(&mut plugins),
            engine_owned,
            left_in_a_busy_store: Vec::new(),
        }
    }
}
