use crate::commands::plugins::VettedRegistryEntry;
use crate::host::native_bridge::{PluginControlError, SharedHostedPlugin};
use crate::host::plugin_registry_store::FileFingerprint;
use crate::host::runtime_scope::RuntimeScopeRefusal;
use crate::host::ui_thread::{release_on_ui_thread, UiThread, UiThreadError};
use daw_engine::timeline::DeviceKind;
use daw_engine::EngineHandle;
use daw_plugin_host::scanner::ScannedPlugin;
// The trait, the resizer and the raw handle are how a plugin's editor is
// reached, and no production body here does that any more: the stores hold
// concrete runtimes, and every editor call lives in `commands::plugin_gui`.
// The fixtures below still implement the trait, so the imports stay for them.
#[cfg(test)]
use daw_plugin_host::AudioPlugin;
#[cfg(test)]
use daw_plugin_host::EditorWindowResizer;
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginParameter;
use daw_plugin_host::PluginParameterEventQueue;
use std::collections::HashMap;
#[cfg(test)]
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, TryLockError};
use std::time::Duration;

/// An instance the command layer owns, because no engine was running when it
/// was loaded.
///
/// The runtime sits in the same shared owner an engine-attached instance has,
/// for its control gate: every vendor call on a dormant instance clones this
/// `Arc` out of `AppState::plugins`, lets go of the map, and makes the call
/// under the owner's bounded per-instance gate. A call that hangs therefore
/// holds only its own instance — never the map — and a call queued behind it
/// refuses as unresponsive at the gate's deadline, exactly as it would on an
/// attached instance. No audio thread ever reaches this owner; only its gate
/// and lifecycle are in use.
///
/// The engine attach (`commands::plugins::attach_dormant_plugins`) unwraps the
/// owner back to the concrete `HostedRuntime` and registers that, which it can
/// only do once no dormant call still holds a clone: an instance some call is
/// still inside stays dormant for the next batch, so the attach can never hand
/// the engine a plugin another thread is calling.
///
/// `name`, `parameters` and `has_gui` mirror `EnginePluginInstanceData`: they
/// are what the load read off the plugin, and the attach registers the instance
/// under exactly those rather than asking a plugin that has since been edited.
/// `chain_kind` mirrors it too: read once off the registry entry the load
/// resolved, and carried through the attach so the strip splice matches what
/// the load already decided.
pub struct PluginInstanceData {
    pub plugin: Arc<SharedHostedPlugin>,
    pub name: String,
    pub parameters: Vec<PluginParameter>,
    pub has_gui: bool,
    pub chain_kind: DeviceKind,
    /// The registry entry the load opened, with the fingerprint it vetted,
    /// carried through the attach onto `EnginePluginInstanceData`.
    pub(crate) load_resolution: VettedRegistryEntry,
}

impl PluginInstanceData {
    /// A dormant record around a runtime, read off the runtime itself.
    ///
    /// The load path spells the three fields out instead, from the values it
    /// already read while the plugin was in its hands — it is the load's own
    /// reading that the attach must register under. This is for the tests that
    /// park a fixture runtime and care about none of them, so `chain_kind`
    /// defaults to `Effect` rather than reading a registry entry no such test
    /// resolves.
    #[cfg(test)]
    pub fn dormant_fixture(plugin: HostedRuntime) -> Self {
        Self::dormant_fixture_in(SharedHostedPlugin::new(plugin))
    }

    /// The same record around an owner the test already built, so it can
    /// shorten the owner's control-gate deadline first.
    #[cfg(test)]
    pub fn dormant_fixture_in(owner: SharedHostedPlugin) -> Self {
        let mut record = Self {
            name: owner.name().to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            load_resolution: VettedRegistryEntry::fixture(),
            plugin: Arc::new(owner),
        };
        let (parameters, has_gui) = record
            .plugin
            .with_control(Duration::from_secs(2), |plugin| {
                Ok::<_, std::convert::Infallible>((plugin.get_parameters(), plugin.has_gui()))
            })
            .expect("a fixture owner nothing else holds must admit control");
        record.parameters = parameters;
        record.has_gui = has_gui;
        record
    }

    /// A dormant record with an editor whose plugin holds every vendor call the
    /// fixture observes — parameter and state reads and writes, editor open and
    /// close — inside itself until the test lets go, with its control gate's
    /// deadline shortened to `gate_deadline`.
    ///
    /// The record is written without asking the plugin anything, since asking
    /// would be a held call.
    #[cfg(test)]
    pub(crate) fn dormant_fixture_holding_vendor_calls(
        name: &str,
        gate_deadline: Duration,
    ) -> (Self, HeldVendorCalls) {
        let (entered_tx, entered) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel::<()>();
        let release_rx = Mutex::new(release_rx);
        let teardown_threads = Arc::new(Mutex::new(Vec::new()));
        let observed_teardowns = Arc::clone(&teardown_threads);

        let mut wrapper =
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), true);
        wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
            let _ = entered_tx.send(());
            // Returns once the test drops `release`, and at once ever after.
            let _ = locked_or_poisoned(&release_rx).recv();
        }));
        wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
            locked_or_poisoned(&observed_teardowns).push(std::thread::current().id());
        }));

        let owner =
            SharedHostedPlugin::new(wrapper.into()).with_control_gate_deadline(gate_deadline);
        (
            Self {
                name: name.to_string(),
                parameters: Vec::new(),
                has_gui: true,
                chain_kind: DeviceKind::Effect,
                load_resolution: VettedRegistryEntry::fixture(),
                plugin: Arc::new(owner),
            },
            HeldVendorCalls {
                entered,
                release,
                teardown_threads,
            },
        )
    }
}

/// The test's side of [`PluginInstanceData::dormant_fixture_holding_vendor_calls`].
#[cfg(test)]
pub(crate) struct HeldVendorCalls {
    /// One message each time a held call has entered the plugin.
    pub entered: std::sync::mpsc::Receiver<()>,
    /// Dropping this lets every held call return, and every later one run
    /// straight through.
    pub release: std::sync::mpsc::Sender<()>,
    /// The thread the plugin's teardown ran on, once it has.
    pub teardown_threads: Arc<Mutex<Vec<std::thread::ThreadId>>>,
}

pub struct EnginePluginInstanceData {
    pub engine_plugin_id: usize,
    pub runtime: Arc<SharedHostedPlugin>,
    pub name: String,
    pub parameters: Vec<PluginParameter>,
    pub has_gui: bool,
    /// How this instance splices into a strip chain — read once off the
    /// registry entry the load resolved (`PluginRegistryEntry::chain_kind`)
    /// and registered under exactly that, the same way `name` is: frozen at
    /// load, and no rescan updates it. `map_device` (`commands/graph.rs`)
    /// reads it back at splice time so an instrument replaces nothing and a
    /// plain effect still does.
    pub chain_kind: DeviceKind,
    /// The queue this plugin writes its own parameter edits into.
    ///
    /// Cloned off the runtime once at load and held here rather than reached
    /// through the control seam on every drain: that seam can wait on the audio
    /// thread, which bypasses a plugin whose lock is held, so draining through
    /// it would trade a knob's latency for a dropout. `None` for a backend that
    /// reports no plugin-side edits.
    pub parameter_events: Option<Arc<PluginParameterEventQueue>>,
    /// The registry entry the load opened and the fingerprint it vetted,
    /// recorded at load the way `chain_kind` is. An offline render rebuilds
    /// this instance from exactly that file, re-vetted against exactly that
    /// fingerprint (`commands::offline_plugins`), and never resolves the plugin
    /// by name again: a rescan since the load may have moved the name to a
    /// different file.
    pub(crate) load_resolution: VettedRegistryEntry,
}

/// The signal one editor teardown completes on.
///
/// A reopen that claims a stale editor's record tears the editor behind it
/// down on its own thread, and the OS-close report that lost the same claim
/// must not answer the shell until that teardown is done: the shell destroys
/// the window the moment the report returns, and both plugin formats un-parent
/// an editor from a live parent or from nothing at all. The loser waits on
/// this signal; the claiming reopen completes it once its teardown returns.
///
/// A condvar pair rather than an atomic flag because the loser has to park
/// rather than poll — the report already crossed a thread to get here, and
/// spinning it for a whole teardown would take that thread back from the
/// executor the teardown itself is running on.
#[derive(Default)]
pub struct EditorTeardownSignal {
    completed: Mutex<bool>,
    completed_notify: Condvar,
}

impl EditorTeardownSignal {
    /// Mark the teardown complete and wake every waiter. Idempotent.
    pub fn complete(&self) {
        *self
            .completed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        self.completed_notify.notify_all();
    }

    /// Wait until [`Self::complete`] ran, or `bound` elapses.
    ///
    /// Answers whether the teardown completed. The bound exists because no
    /// teardown is worth parking a report behind forever: the claiming reopen
    /// is itself bounded by the editor-call deadlines, and the shell holds its
    /// own destroy deadline besides — see the caller for how this bound is
    /// sized against that one.
    pub fn wait_until_completed(&self, bound: Duration) -> bool {
        let deadline = std::time::Instant::now() + bound;
        let mut completed = self
            .completed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while !*completed {
            let now = std::time::Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, timed_out) = self
                .completed_notify
                .wait_timeout(completed, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            completed = guard;
            if timed_out.timed_out() {
                return *completed;
            }
        }
        true
    }
}

/// The host's plugin editor window bookkeeping.
///
/// Two maps behind the one mutex the whole editor lifecycle already shares:
/// the recorded window labels, and the teardown handshake for records a reopen
/// has claimed but not yet finished tearing down. Behind one mutex because
/// claiming a record and registering the handshake that claim owes are a
/// single step — a report that loses the claim must find the teardown it is
/// held to, with no gap between the record's removal and the registration
/// naming who is tearing the editor down.
///
/// The wait itself never happens under this mutex: the claimant registers,
/// tears the editor down with the lock released, and completes; the loser
/// takes the signal out, drops the guard, and parks on the signal alone.
#[derive(Default)]
pub struct PluginWindowRecords {
    /// Recorded editor windows, keyed by instance id → window label. A label
    /// names one opening — see
    /// [`plugin_editor_window_label`](crate::host::plugin_window::plugin_editor_window_label).
    labels: HashMap<String, String>,
    /// The teardown in flight for a claimed record, keyed by instance id.
    /// Present only between a reopen's claim of a stale record and the
    /// completion of the teardown that claim owns.
    teardowns: HashMap<String, Arc<EditorTeardownSignal>>,
}

impl PluginWindowRecords {
    /// The instance's recorded editor window label, if it has one.
    pub fn get(&self, instance_id: &str) -> Option<&String> {
        self.labels.get(instance_id)
    }

    /// Record the window label of one editor opening.
    pub fn insert(&mut self, instance_id: String, window_label: String) {
        self.labels.insert(instance_id, window_label);
    }

    /// Remove the instance's recorded window label and answer it.
    ///
    /// Handshake state is not touched: it belongs to the claim that put it
    /// there, and only that claim's completion takes it back out.
    pub fn remove(&mut self, instance_id: &str) -> Option<String> {
        self.labels.remove(instance_id)
    }

    /// Whether no editor window is recorded — the question the shutdown and
    /// unload passes ask as "is there any editor left?".
    pub fn is_empty(&self) -> bool {
        self.labels.is_empty()
    }

    /// Every instance with a recorded editor window.
    pub fn instance_ids(&self) -> impl Iterator<Item = &str> {
        self.labels.keys().map(String::as_str)
    }

    /// Every recorded window label.
    pub fn labels(&self) -> impl Iterator<Item = &str> {
        self.labels.values().map(String::as_str)
    }

    /// Take every recorded window label, leaving none behind.
    ///
    /// For the pass that destroys every editor window: the labels come out and
    /// the record empties in the one step, under the lock the caller holds.
    pub fn take_labels(&mut self) -> Vec<String> {
        std::mem::take(&mut self.labels).into_values().collect()
    }

    /// Register the teardown a claiming reopen is about to run.
    ///
    /// Replaces any teardown still registered for the instance: a claim that
    /// never completed has nothing left to wait for once a newer claim owns
    /// the editor, and that older claim's waiters are bounded anyway.
    pub fn register_teardown(&mut self, instance_id: &str, signal: Arc<EditorTeardownSignal>) {
        self.teardowns.insert(instance_id.to_string(), signal);
    }

    /// The teardown in flight for the instance, if a claim is mid-teardown.
    pub fn teardown_in_flight(&self, instance_id: &str) -> Option<Arc<EditorTeardownSignal>> {
        self.teardowns.get(instance_id).cloned()
    }

    /// Forget the registered teardown, but only if it is still this one.
    ///
    /// A newer claim may have replaced it, and taking that one out would leave
    /// the new claim's losing reports nothing to find.
    pub fn forget_teardown(&mut self, instance_id: &str, signal: &Arc<EditorTeardownSignal>) {
        let still_this_one = self
            .teardowns
            .get(instance_id)
            .is_some_and(|registered| Arc::ptr_eq(registered, signal));
        if still_this_one {
            self.teardowns.remove(instance_id);
        }
    }
}

pub struct AppState {
    /// Native audio engine handle (audio-owner thread + lock-free scheduler).
    /// None until the first `apply_graph_commands` batch lazily starts it
    /// (#1984). Declared before engine-owned runtime maps so app teardown
    /// drops the stream before active CLAP runtimes.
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
    /// This is the native realisation of `AudioGraphClipSource.sourceId`
    /// (`src/modules/AudioEngine/models/AudioGraphBackend.ts`): the identity
    /// crosses the seam, the PCM is registered here once through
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
    /// `LevainInstance` already loaded from a committed bank. See
    /// `commands::levain`.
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
    /// (kind, VCA fold, chain occupancy) batch validation needs. See
    /// `commands::graph`.
    pub graph: Arc<Mutex<crate::commands::graph::GraphRegistry>>,
    /// A stopped VST3 activation suspends live batch publication through the UI visit.
    pub(crate) detector_setup: RwLock<()>,
    /// Offline mapping sessions: probe registries `map_graph_batch` keeps
    /// across one render's applies so the TS backend's `prior` does not
    /// re-cross the wire every batch (#2225). Control-side only, LRU-capped;
    /// see `commands::graph::GraphMappingSessions`.
    pub graph_mapping_sessions: Arc<Mutex<crate::commands::graph::GraphMappingSessions>>,
    /// The retrospective arm the renderer last asked for: a project track
    /// strip and a channel count, or `None`.
    ///
    /// Set by `arm_retrospective_capture`, cleared by
    /// `disarm_retrospective_capture`, and nothing else writes it — in
    /// particular it survives an engine retire, because the armed ring lives
    /// inside one `EngineHandle` and dies with it while the renderer's punch
    /// stays enabled. Every graph batch applied to the live engine re-applies
    /// it (`commands::engine_retrospective::apply_desired_retrospective_arm`),
    /// which is how an engine booted after the arm, or rebuilt after a device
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
    /// no teardown. See `commands::dormant_reattach::close_dormant_reattach`.
    pub dormant_reattach_closed: AtomicBool,
    /// The durable half of `plugin_registry`: the file a scan writes and the
    /// first plugin-touching command reads back, so a relaunched app resolves
    /// a saved project's plugins without a manual scan. Control-side only —
    /// every method on it touches the filesystem. See
    /// `host::plugin_registry_store`.
    pub plugin_registry_store: Arc<crate::host::plugin_registry_store::PluginRegistryStore>,
    /// The offline renders in flight, by the id their caller named, and the
    /// cancels that arrived before their render did. See
    /// `commands::offline_plugins::OfflineRenders`.
    pub offline_renders: Arc<Mutex<crate::commands::offline_plugins::OfflineRenders>>,
}

/// One registered piece of timeline material: planar stereo PCM and the rate
/// it was decoded at.
///
/// `right` is empty for mono material, matching `daw_engine::TimelineClip`'s
/// own convention, and `sample_rate` is the *material's* rate — a clip
/// scheduled onto an engine running at a different rate is converted at the
/// clip's `playback_rate` (rate conversion, not time stretch).
///
/// The channels are shared, not owned: one registration allocates the PCM once
/// and every clip scheduled over it holds the same allocation. Material is
/// immutable once registered — re-registering an id replaces the whole sample —
/// so there is nothing for sharing to race against, and the clips a project
/// makes of one take (loop passes, comp regions, gap fills) cost a pointer each
/// instead of a copy each.
#[derive(Clone, Debug)]
pub struct TimelineSample {
    pub left: Arc<[f32]>,
    pub right: Arc<[f32]>,
    pub sample_rate: f32,
}

impl TimelineSample {
    /// Total bytes of decoded planar PCM held in memory for this sample.
    pub fn byte_len(&self) -> usize {
        (self.left.len() + self.right.len()) * std::mem::size_of::<f32>()
    }
}

/// Default byte budget for the native timeline sample pool: 512 MiB.
/// At 48 kHz 32-bit float stereo (~375 KiB/sec), this holds ~23 minutes of decoded PCM.
pub const DEFAULT_TIMELINE_SAMPLE_POOL_BYTES: usize = 512 * 1024 * 1024;

#[derive(Clone, Debug)]
struct TimelineSampleEntry {
    sample: TimelineSample,
    touched: u64,
    byte_len: usize,
}

/// Why a legacy timeline registration was not admitted into the sample pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyMaterialRefusal {
    /// The pool is fenced: registration must go through a material lease.
    LeaseRequired,
    /// The pool's byte count would overflow.
    ByteCountOverflow,
    /// The sample exceeds the byte budget or the retirement capacity.
    OverBudget,
}

impl std::fmt::Display for LegacyMaterialRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::LeaseRequired => "Legacy timeline registration requires a material lease",
            Self::ByteCountOverflow => "Timeline byte count overflow",
            Self::OverBudget => {
                "Timeline sample exceeds the native pool budget or retirement capacity"
            }
        })
    }
}

impl std::error::Error for LegacyMaterialRefusal {}

/// A bounded, LRU-evicting pool of decoded timeline PCM material (#2229).
///
/// Decoded timeline material is registered once via `register_timeline_sample` and
/// resolved by `schedule-clip` during graph mapping. To bound native process RSS
/// across repeated project exports and long sessions, registrations exceeding `max_bytes`
/// evict the least-recently-registered sample(s).
#[derive(Clone, Debug)]
pub struct TimelineSamplePool {
    samples: HashMap<String, TimelineSampleEntry>,
    touch_counter: u64,
    total_bytes: usize,
    max_bytes: usize,
    pub(crate) residency: crate::commands::timeline_sample_lifecycle::TimelineMaterialResidency,
}

impl TimelineSamplePool {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            samples: HashMap::new(),
            touch_counter: 0,
            total_bytes: 0,
            max_bytes,
            residency: Default::default(),
        }
    }

    pub fn get(&self, id: &str) -> Option<&TimelineSample> {
        self.samples.get(id).map(|e| &e.sample)
    }

    pub fn contains_key(&self, id: &str) -> bool {
        self.samples.contains_key(id)
    }

    pub fn len(&self) -> usize {
        self.samples.len() + self.residency.resident_len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes + self.residency.accounted_bytes()
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn set_max_bytes(&mut self, max_bytes: usize) {
        self.max_bytes = max_bytes;
        while self.total_bytes > self.max_bytes && !self.samples.is_empty() {
            let Some(oldest) = self
                .samples
                .iter()
                .min_by_key(|(_, e)| e.touched)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(entry) = self.samples.remove(&oldest) {
                self.residency.remember_retired(None, &entry.sample);
                self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
            }
        }
    }

    pub(crate) fn has_legacy_material_readers(&self) -> bool {
        self.samples.values().any(|entry| {
            Arc::strong_count(&entry.sample.left) > 1
                || (!entry.sample.right.is_empty() && Arc::strong_count(&entry.sample.right) > 1)
        }) || self.residency.has_legacy_readers()
    }

    pub(crate) fn admit_legacy_material(
        &self,
        id: &str,
        bytes: usize,
    ) -> Result<(), LegacyMaterialRefusal> {
        if self.residency.fenced() {
            return Err(LegacyMaterialRefusal::LeaseRequired);
        }
        let reclaimable: usize = self
            .samples
            .values()
            .filter(|row| {
                Arc::strong_count(&row.sample.left) == 1
                    && (row.sample.right.is_empty() || Arc::strong_count(&row.sample.right) == 1)
            })
            .map(|row| row.byte_len)
            .sum();
        let minimum = self
            .total_bytes()
            .checked_add(bytes)
            .ok_or(LegacyMaterialRefusal::ByteCountOverflow)?
            .saturating_sub(reclaimable);
        if bytes > self.max_bytes
            || minimum > self.max_bytes
            || !self.residency.can_track_material(
                self.samples.len() + usize::from(!self.samples.contains_key(id)),
            )
        {
            return Err(LegacyMaterialRefusal::OverBudget);
        }
        Ok(())
    }

    pub fn insert(&mut self, id: String, sample: TimelineSample) {
        self.touch_counter += 1;
        let touched = self.touch_counter;
        let byte_len = sample.byte_len();
        if let Some(prev) = self.samples.remove(&id) {
            self.residency.remember_retired(None, &prev.sample);
            self.total_bytes = self.total_bytes.saturating_sub(prev.byte_len);
        }
        self.samples.insert(
            id.clone(),
            TimelineSampleEntry {
                sample,
                touched,
                byte_len,
            },
        );
        self.total_bytes += byte_len;
        while self.total_bytes() > self.max_bytes && self.samples.len() > 1 {
            let Some(oldest) = self
                .samples
                .iter()
                .filter(|(k, _)| *k != &id)
                .min_by_key(|(_, e)| e.touched)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some(entry) = self.samples.remove(&oldest) {
                self.residency.remember_retired(None, &entry.sample);
                self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
            }
        }
    }

    pub fn remove(&mut self, id: &str) -> Option<TimelineSample> {
        let entry = self.samples.remove(id)?;
        self.residency.remember_retired(None, &entry.sample);
        self.total_bytes = self.total_bytes.saturating_sub(entry.byte_len);
        Some(entry.sample)
    }

    pub fn clear(&mut self) {
        for entry in self.samples.values() {
            self.residency.remember_retired(None, &entry.sample);
        }
        self.samples.clear();
        self.total_bytes = 0;
    }
}

impl Default for TimelineSamplePool {
    fn default() -> Self {
        Self::new(DEFAULT_TIMELINE_SAMPLE_POOL_BYTES)
    }
}

#[derive(Clone, Debug)]
pub struct PluginRegistryEntry {
    pub path: String,
    /// `ScannedPlugin::id`: the hash of the path this plugin was scanned at.
    /// Carried on the entry, not just used as its key, because an entry is also
    /// reachable under the CLAP descriptor id and still has to be able to say
    /// which scanned file it came from.
    pub stable_id: String,
    /// The plugin's own move-survivable descriptor identity — CLAP's reverse-DNS
    /// id, VST3's class CID. Empty when the scan read no usable descriptor.
    pub descriptor_id: String,
    pub format: String,
    pub name: String,
    /// Total audio channels the plugin declared through `clap.audio-ports` when
    /// it was scanned, and whether it implements `clap.gui`.
    ///
    /// `capability_metadata_reason` is present exactly when these three are
    /// unqueried defaults rather than facts — a targeted activation rescan, for
    /// one, reads the descriptor only and never creates the instance these
    /// answers come from. Read the counts without reading the reason and a
    /// default becomes indistinguishable from a measurement.
    pub num_inputs: u32,
    pub num_outputs: u32,
    pub has_custom_ui: bool,
    pub capability_metadata_reason: Option<String>,
    /// How this plugin splices into a native strip chain — [`DeviceKind::Generator`]
    /// for an instrument, [`DeviceKind::Effect`] for everything else. Read once
    /// at load (`commands::plugins::load_plugin`) and carried onto the
    /// instance record so a chain splice never has to re-read the registry.
    pub chain_kind: DeviceKind,
    /// The fingerprint of `path`'s file when this entry was last checked
    /// against it: at the scan that published it, at the hydration that
    /// admitted it, or around the targeted rescan that refreshed it.
    ///
    /// A load compares the file against this before it opens anything
    /// (`commands::plugins::resolve_registry_entry`), so `None` — an entry
    /// nobody fingerprinted — is a mismatch, never a pass.
    pub(crate) scanned_fingerprint: Option<FileFingerprint>,
}

impl PluginRegistryEntry {
    /// The registry row a scanned plugin resolves to.
    ///
    /// The single mapping from a scan result to a registry row: the scan's own
    /// index, the persisted registry and the activation rescan all go through
    /// it, so none of them can come to disagree about what a scanned plugin
    /// means.
    ///
    /// `capability_metadata_reason` travels with the values it qualifies and is
    /// never dropped on the way through. A row that kept the counts and lost
    /// the reason would state as fact what the scan recorded as unknown.
    ///
    /// The fingerprint is the caller's, because only the caller knows when it
    /// last looked at the file; see [`Self::scanned_fingerprint`].
    pub(crate) fn from_scanned(
        plugin: &ScannedPlugin,
        scanned_fingerprint: Option<FileFingerprint>,
    ) -> Self {
        Self {
            path: plugin.path.clone(),
            stable_id: plugin.id.clone(),
            descriptor_id: plugin.descriptor_id.clone(),
            format: plugin.format.clone(),
            name: plugin.name.clone(),
            num_inputs: plugin.num_inputs,
            num_outputs: plugin.num_outputs,
            has_custom_ui: plugin.has_custom_ui,
            capability_metadata_reason: plugin.capability_metadata_reason.clone(),
            chain_kind: chain_kind_for_category(&plugin.category),
            scanned_fingerprint,
        }
    }
}

/// The chain splice a scanned category resolves to.
///
/// The browser routes on the category string; the native chain splices on
/// this kind. Both read the same scan answer so they cannot disagree about
/// what one plugin is. `"instrument"` is the one category the scanner emits
/// for CLAP's `instrument`/`synthesizer`/`sampler` features and VST3's
/// `Instrument` sub-categories (`scanner.rs`, `vst3_scanner.rs`); every other
/// category — including a note effect or an unqueried default — replaces the
/// chain signal rather than joining it.
fn chain_kind_for_category(category: &str) -> DeviceKind {
    if category == "instrument" {
        DeviceKind::Generator
    } else {
        DeviceKind::Effect
    }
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
    /// startup disarm (#4752).
    pub fn begin_renderer_session(&self) -> u64 {
        self.session_generation.fetch_add(1, Ordering::AcqRel) + 1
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

/// Take a lock whose data stays usable after a panic elsewhere.
///
/// Every store here is a plain map or vec: a thread that panicked mid-write left
/// it consistent enough to keep serving, and refusing to read it would turn one
/// panic into a whole subsystem — teardown included — that can never run again.
pub(crate) fn locked_or_poisoned<Value>(lock: &Mutex<Value>) -> MutexGuard<'_, Value> {
    match lock.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Take a store's lock, refusing rather than parking when this is the shell's
/// UI thread.
///
/// `None` means the store was busy and the caller must do without it. Only the
/// UI thread refuses. No path holds the command-owned store across a plugin
/// call — every dormant call clones its runtime out first — but a holder that
/// ever did would be waiting on this very thread for its editor call, and the
/// refusal keeps that from becoming a wait the shell only leaves through its
/// force-exit. Every other caller is a worker, and a worker waiting closes no
/// cycle.
///
/// A poisoned store is still handed over, for the reason
/// [`locked_or_poisoned`] gives: teardown is exactly what must survive a panic
/// somewhere else.
fn claimed_unless_the_ui_thread_would_park<'store, Value, Ui: UiThread + ?Sized>(
    lock: &'store Mutex<Value>,
    ui: &Ui,
) -> Option<MutexGuard<'store, Value>> {
    if !ui.is_ui_thread() {
        return Some(locked_or_poisoned(lock));
    }

    match lock.try_lock() {
        Ok(guard) => Some(guard),
        Err(TryLockError::WouldBlock) => None,
        Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
    }
}

/// Empty a store into a vec of its values, every one handed back **undropped**.
///
/// Dropping a plugin instance runs the plugin's own teardown — third-party code
/// of unbounded duration — and running that inside the store's critical section
/// parks every other plugin command for its whole length. So the values leave
/// the guard alive and the caller drops them outside it, the discipline
/// [`sweep_retired_runtimes`] keeps for the retirement vec.
fn take_store_values<Value>(store: &mut HashMap<String, Value>) -> Vec<Value> {
    std::mem::take(store).into_values().collect()
}

fn retain_runtime_once<Runtime>(retired_runtimes: &mut Vec<Arc<Runtime>>, runtime: Arc<Runtime>) {
    if retired_runtimes
        .iter()
        .any(|retired_runtime| Arc::ptr_eq(retired_runtime, &runtime))
    {
        return;
    }

    retired_runtimes.push(runtime);
}

/// Move every retired runtime the scheduler has already released out of the vec
/// and hand it back to the caller — *without* dropping it.
///
/// The retirement vec exists so the render callback never final-drops a hosted
/// plugin: removal from the scheduler is *queued*, so at the moment a runtime is
/// retired the audio thread may still be holding — and processing — the
/// `HostedPluginSlot` that owns the second `Arc`. Freeing then is a use-after-free
/// on the audio thread.
///
/// The scheduler's own `Arc` is therefore the acknowledgment: when the slot is
/// dropped, that clone goes with it, and a retirement entry whose strong count
/// is back to 1 is provably referenced by nothing but this vec. An entry the
/// scheduler still holds keeps a count above 1 and survives every sweep — the
/// conservatism is unchanged, this only marks the point at which it stops being
/// needed.
///
/// The released entries are *returned* rather than freed here because dropping
/// one runs CLAP teardown — arbitrary third-party code, including a plugin's
/// `destroy`, which may take unbounded time. See `sweep_retired_runtimes` for
/// the lock discipline that depends on this.
fn take_released_retired_runtimes<Runtime>(
    retired_runtimes: &mut Vec<Arc<Runtime>>,
) -> Vec<Arc<Runtime>> {
    let (released_runtimes, scheduler_held_runtimes): (Vec<_>, Vec<_>) =
        std::mem::take(retired_runtimes)
            .into_iter()
            .partition(|retired_runtime| Arc::strong_count(retired_runtime) == 1);
    *retired_runtimes = scheduler_held_runtimes;
    released_runtimes
}

/// Reclaim every released runtime in a retirement vec, running its teardown
/// outside the retirement critical section.
///
/// Dropping a released runtime runs the plugin's own teardown — CLAP
/// `deactivate`/`destroy`, VST3 `setActive(false)`/`terminate` — which is
/// third-party code of unbounded duration. Doing that while the retirement mutex is held
/// would park every concurrent `retain_retired_engine_plugin` (i.e. every
/// unload) for the whole teardown, so the released entries are taken out under
/// the lock, the guard is released, and only then are they dropped.
///
/// The teardown itself runs on the shell's UI thread, because both formats bind
/// it to the main thread: CLAP marks `deactivate` and `destroy` `[main-thread]`,
/// and VST3 binds `setActive`, `terminate` and the module's exit to the UI
/// thread. A sweep whose hop never lands puts the runtimes back, so the next
/// sweep tries again; tearing them down here instead would make the plugin's
/// teardown the crash a Qt-based plugin turns an off-thread call into.
fn sweep_retired_runtimes<Runtime, Ui>(
    retired_runtimes: &Mutex<Vec<Arc<Runtime>>>,
    releases_in_flight: &AtomicUsize,
    ui: &Ui,
) where
    Runtime: Send + Sync + 'static,
    Ui: UiThread + ?Sized,
{
    // The in-flight count rises under the same lock that takes the runtimes
    // out, so a reader holding that lock never sees them in neither place.
    let (released_runtimes, _in_flight) = {
        let mut retired_runtimes = locked_or_poisoned(retired_runtimes);
        let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);
        let in_flight = InFlightReleases::begin(releases_in_flight, released_runtimes.len());
        (released_runtimes, in_flight)
    };
    if released_runtimes.is_empty() {
        return;
    }

    // Guard released. Plugin teardown runs with the retirement mutex free.
    if let Err((unreleased, reason)) = release_on_ui_thread(ui, released_runtimes) {
        eprintln!(
            "[Plugin] {} retired runtime(s) kept for the next sweep: {reason}",
            unreleased.len()
        );
        let mut retired_runtimes = locked_or_poisoned(retired_runtimes);
        for runtime in unreleased {
            retain_runtime_once(&mut retired_runtimes, runtime);
        }
    }
    // `_in_flight` falls last, after the put-back above, so a reader never
    // sees the runtimes in neither the vec nor the count.
}

/// Runtimes a sweep has taken out of the retirement vec and not yet finished
/// releasing, counted for exactly as long as this guard lives.
///
/// A guard rather than a pair of calls so no exit path from the sweep — the
/// hop landing, the put-back, a panic in a plugin's teardown — can leave the
/// count raised and the quit cascade waiting for a release that is over.
struct InFlightReleases<'count> {
    count: &'count AtomicUsize,
    runtimes: usize,
}

impl<'count> InFlightReleases<'count> {
    fn begin(count: &'count AtomicUsize, runtimes: usize) -> Self {
        count.fetch_add(runtimes, Ordering::SeqCst);
        Self { count, runtimes }
    }
}

impl Drop for InFlightReleases<'_> {
    fn drop(&mut self) {
        self.count.fetch_sub(self.runtimes, Ordering::SeqCst);
    }
}

/// Why an operation against an engine-owned plugin instance did not succeed:
/// the instance could not be found, or its control path refused or failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnginePluginControlError<E> {
    /// The engine plugin table was poisoned; `cause` is the poison's text.
    TableUnlockable {
        cause: String,
    },
    NoInstance {
        instance_id: String,
    },
    Control(PluginControlError<E>),
}

impl<E: std::fmt::Display> std::fmt::Display for EnginePluginControlError<E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TableUnlockable { cause } => {
                write!(f, "Failed to lock engine_plugins: {}", cause)
            }
            Self::NoInstance { instance_id } => {
                write!(f, "No engine-owned plugin instance: {}", instance_id)
            }
            Self::Control(error) => error.fmt(f),
        }
    }
}

impl<E: std::fmt::Debug + std::fmt::Display> std::error::Error for EnginePluginControlError<E> {}

impl<E> From<PluginControlError<E>> for EnginePluginControlError<E> {
    fn from(error: PluginControlError<E>) -> Self {
        Self::Control(error)
    }
}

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

    pub fn retain_retired_engine_plugin(&self, runtime: Arc<SharedHostedPlugin>) {
        match self.retired_engine_plugins.lock() {
            Ok(mut retired_plugins) => {
                retain_runtime_once(&mut retired_plugins, runtime);
            }
            Err(poisoned) => {
                let mut retired_plugins = poisoned.into_inner();
                retain_runtime_once(&mut retired_plugins, runtime);
            }
        }
    }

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

    /// Reclamation point for the retirement vec. Runs off the audio thread, on
    /// the load and unload paths and once more at app exit — the moments a
    /// plugin's memory is about to be wanted again, plus the terminal one — and
    /// frees only runtimes the scheduler has demonstrably released. Teardown
    /// runs with the retirement mutex free; see `sweep_retired_runtimes`.
    ///
    /// `ui` is the thread that teardown runs on; see `sweep_retired_runtimes`.
    pub fn sweep_retired_engine_plugins<Ui: UiThread + ?Sized>(&self, ui: &Ui) {
        sweep_retired_runtimes(
            &self.retired_engine_plugins,
            &self.retired_releases_in_flight,
            ui,
        );
    }

    /// Retired runtimes whose teardown has not run: the ones in the retirement
    /// vec, plus the ones a sweep took out and is still releasing on the UI
    /// thread.
    ///
    /// Both are read under the retirement lock, which is also where a sweep
    /// moves a runtime from one to the other, so none is ever counted in
    /// neither.
    pub fn unreclaimed_retirement_count(&self) -> usize {
        let retired = locked_or_poisoned(&self.retired_engine_plugins);
        retired.len() + self.retired_releases_in_flight.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::plugin_window::NoWindowHost;
    use daw_plugin_host::PluginError;

    /// A hosted plugin that is not a `ClapWrapper`.
    ///
    /// The editor path used to reach a plugin only by downcasting it to that
    /// one concrete type, so a backend like this one got "Plugin", "no editor"
    /// and a refusal naming CLAP no matter what it implemented. Restore either
    /// downcast and every assertion in
    /// `a_non_clap_backend_is_reached_through_the_trait` fails.
    struct EditorBackedTestPlugin {
        editor_open: Arc<std::sync::atomic::AtomicBool>,
    }

    impl AudioPlugin for EditorBackedTestPlugin {
        fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

        fn set_parameter(&mut self, _: u32, _: f64) {}

        fn get_parameters(&self) -> Vec<PluginParameter> {
            Vec::new()
        }

        fn get_state(&self) -> Result<Vec<u8>, PluginError> {
            Ok(Vec::new())
        }

        fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
            Ok(())
        }

        fn get_name(&self) -> &str {
            "Test Backend Plugin"
        }

        fn has_gui(&self) -> bool {
            true
        }

        fn open_gui(&mut self, _: *mut c_void) -> Result<(u32, u32), PluginError> {
            self.editor_open
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok((640, 480))
        }

        fn close_gui(&mut self) {
            self.editor_open
                .store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }

    /// A backend that resizes its own editor, the way a real one does from
    /// inside the plugin's own call into the host.
    struct SelfResizingTestPlugin {
        /// Every editor call in order, so a resizer installed after the open is
        /// visible as one.
        calls: Arc<Mutex<Vec<&'static str>>>,
        resize: Option<EditorWindowResizer>,
    }

    impl AudioPlugin for SelfResizingTestPlugin {
        fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

        fn set_parameter(&mut self, _: u32, _: f64) {}

        fn get_parameters(&self) -> Vec<PluginParameter> {
            Vec::new()
        }

        fn get_state(&self) -> Result<Vec<u8>, PluginError> {
            Ok(Vec::new())
        }

        fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
            Ok(())
        }

        fn has_gui(&self) -> bool {
            true
        }

        fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
            self.calls.lock().expect("call log").push("resizer");
            self.resize = Some(resize);
        }

        fn open_gui(&mut self, _: *mut c_void) -> Result<(u32, u32), PluginError> {
            self.calls.lock().expect("call log").push("open");
            // What a view does while it lays itself out against its new parent.
            let resize = self
                .resize
                .as_ref()
                // No resizer means the host opened against no window at all.
                .ok_or(PluginError::GuiUnsupported)?;
            resize(1024, 768);
            Ok((1024, 768))
        }
    }

    /// The `(width, height)` sizes a recording window was told, in order.
    type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

    /// The host window a self-resizing editor reaches.
    fn recording_resizer(
        calls: &Arc<Mutex<Vec<&'static str>>>,
    ) -> (EditorWindowResizer, WindowSizes) {
        let sizes = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&sizes);
        let calls = Arc::clone(calls);
        let resize: EditorWindowResizer = Arc::new(move |width, height| {
            calls.lock().expect("call log").push("window");
            recorded.lock().expect("sizes").push((width, height));
        });
        (resize, sizes)
    }

    /// A plugin editor resizes itself, and it may do so during the attach — so
    /// the host's window has to be reachable before the editor is opened, not
    /// after it reports a size.
    #[test]
    fn the_window_resizer_reaches_the_plugin_before_its_editor_opens() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let (resize, sizes) = recording_resizer(&calls);
        let mut plugin = SelfResizingTestPlugin {
            calls: Arc::clone(&calls),
            resize: None,
        };

        plugin.set_editor_window_resizer(resize);
        let size = plugin
            .open_gui(std::ptr::null_mut())
            .expect("a plugin given a resizer before the open can use it during one");

        assert_eq!(size, (1024, 768));
        assert_eq!(
            *calls.lock().expect("call log"),
            ["resizer", "open", "window"],
            "the resizer must be installed before the open, and reach the host window from inside it"
        );
        assert_eq!(*sizes.lock().expect("sizes"), [(1024, 768)]);
    }

    /// A backend that overrides no editor method and takes the trait defaults.
    struct SilentTestPlugin;

    impl AudioPlugin for SilentTestPlugin {
        fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

        fn set_parameter(&mut self, _: u32, _: f64) {}

        fn get_parameters(&self) -> Vec<PluginParameter> {
            Vec::new()
        }

        fn get_state(&self) -> Result<Vec<u8>, PluginError> {
            Ok(Vec::new())
        }

        fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
            Ok(())
        }
    }

    #[test]
    fn a_non_clap_backend_is_reached_through_the_trait() {
        let editor_open = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut plugin = EditorBackedTestPlugin {
            editor_open: Arc::clone(&editor_open),
        };

        assert_eq!(plugin.get_name(), "Test Backend Plugin");
        assert!(
            plugin.has_gui(),
            "a backend that reports an editor must be believed"
        );
        assert_eq!(
            plugin
                .open_gui(std::ptr::null_mut())
                .expect("the backend's editor opens"),
            (640, 480),
            "the editor size must come from the plugin, not from a downcast that missed"
        );
        assert!(
            editor_open.load(std::sync::atomic::Ordering::SeqCst),
            "open_gui must mark the editor open"
        );

        plugin.close_gui();
        assert!(
            !editor_open.load(std::sync::atomic::Ordering::SeqCst),
            "close_gui must mark the editor closed"
        );
    }

    /// The defaults are answers a backend can stand behind, and none of them
    /// names a format: "not a CLAP plugin" was a true statement about the wrong
    /// subject, and it will be wrong again for the next format.
    #[test]
    fn a_backend_with_no_editor_refuses_without_naming_a_format() {
        let mut plugin = SilentTestPlugin;

        assert_eq!(plugin.get_name(), "Plugin");
        assert!(!plugin.has_gui());

        let refusal = plugin
            .open_gui(std::ptr::null_mut())
            .expect_err("a plugin with no editor cannot open one");
        assert!(matches!(refusal, PluginError::GuiUnsupported), "{refusal}");
        let refusal = refusal.to_string();
        assert_eq!(refusal, "Plugin does not support GUI");
        assert!(
            !refusal.contains("CLAP"),
            "the refusal must describe the plugin, not the format it is not: {refusal}"
        );

        // A plugin with no editor has nothing to close, and closing it is not an
        // error a caller has to guard against.
        plugin.close_gui();
    }

    #[test]
    fn retain_runtime_once_pushes_new_runtime() {
        let runtime = Arc::new(17_u32);
        let mut retired_runtimes = Vec::new();

        retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));

        assert_eq!(retired_runtimes.len(), 1);
        assert!(Arc::ptr_eq(&retired_runtimes[0], &runtime));
    }

    #[test]
    fn retain_runtime_once_dedupes_same_runtime_arc() {
        let runtime = Arc::new(17_u32);
        let mut retired_runtimes = Vec::new();

        retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));
        retain_runtime_once(&mut retired_runtimes, Arc::clone(&runtime));

        assert_eq!(retired_runtimes.len(), 1);
        assert!(Arc::ptr_eq(&retired_runtimes[0], &runtime));
    }

    #[test]
    fn retain_runtime_once_keeps_distinct_runtimes() {
        let first_runtime = Arc::new(17_u32);
        let second_runtime = Arc::new(17_u32);
        let mut retired_runtimes = Vec::new();

        retain_runtime_once(&mut retired_runtimes, Arc::clone(&first_runtime));
        retain_runtime_once(&mut retired_runtimes, Arc::clone(&second_runtime));

        assert_eq!(retired_runtimes.len(), 2);
        assert!(Arc::ptr_eq(&retired_runtimes[0], &first_runtime));
        assert!(Arc::ptr_eq(&retired_runtimes[1], &second_runtime));
    }

    /// The retirement vec had no reader, drain or clear anywhere: every
    /// engine-owned unload leaked a fully activated CLAP runtime for the life
    /// of the process. Once the scheduler has dropped its own reference there
    /// is nothing left to protect, and the entry must go.
    #[test]
    fn taking_released_runtimes_removes_one_the_scheduler_has_released() {
        let mut retired_runtimes = vec![Arc::new(17_u32)];

        let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);

        assert!(retired_runtimes.is_empty());
        assert_eq!(released_runtimes.len(), 1);
    }

    /// The other half of the same invariant, and the reason the vec exists:
    /// while the scheduler still holds the runtime, the audio thread may still
    /// be processing it. Freeing then is a use-after-free.
    #[test]
    fn taking_released_runtimes_keeps_one_the_scheduler_still_references() {
        let scheduler_reference = Arc::new(17_u32);
        let mut retired_runtimes = vec![Arc::clone(&scheduler_reference)];

        assert!(take_released_retired_runtimes(&mut retired_runtimes).is_empty());
        assert_eq!(retired_runtimes.len(), 1);
        assert!(Arc::ptr_eq(&retired_runtimes[0], &scheduler_reference));

        // Releasing the scheduler's reference is the acknowledgment the sweep
        // waits for; the next sweep reclaims it.
        drop(scheduler_reference);
        assert_eq!(
            take_released_retired_runtimes(&mut retired_runtimes).len(),
            1
        );

        assert!(retired_runtimes.is_empty());
    }

    /// A sweep never sees a vec of one kind: an unload retires a runtime while
    /// earlier ones are still held by the scheduler. Exactly the released ones
    /// must leave, and the held ones must survive in place.
    #[test]
    fn a_mixed_retirement_vec_loses_only_the_released_runtimes() {
        let first_scheduler_reference = Arc::new(1_u32);
        let second_scheduler_reference = Arc::new(2_u32);
        let mut retired_runtimes = vec![
            Arc::new(10_u32),
            Arc::clone(&first_scheduler_reference),
            Arc::new(11_u32),
            Arc::clone(&second_scheduler_reference),
            Arc::new(12_u32),
        ];

        let released_runtimes = take_released_retired_runtimes(&mut retired_runtimes);

        assert_eq!(
            released_runtimes.iter().map(|r| **r).collect::<Vec<_>>(),
            vec![10, 11, 12],
            "every runtime the scheduler released must be handed back"
        );
        assert_eq!(retired_runtimes.len(), 2);
        assert!(Arc::ptr_eq(
            &retired_runtimes[0],
            &first_scheduler_reference
        ));
        assert!(Arc::ptr_eq(
            &retired_runtimes[1],
            &second_scheduler_reference
        ));
    }

    /// Dropping a released runtime runs CLAP teardown — third-party code of
    /// unbounded duration. Running it under the retirement mutex parks every
    /// concurrent unload for its whole duration, so the sweep must release the
    /// guard first. Observed by asking, from inside the teardown itself,
    /// whether the retirement lock is free.
    struct RetirementLockProbe {
        retired_runtimes: Arc<Mutex<Vec<Arc<RetirementLockProbe>>>>,
        retirement_lock_was_free: Arc<std::sync::atomic::AtomicBool>,
    }

    impl Drop for RetirementLockProbe {
        fn drop(&mut self) {
            let retirement_lock_was_free = self.retired_runtimes.try_lock().is_ok();
            self.retirement_lock_was_free.store(
                retirement_lock_was_free,
                std::sync::atomic::Ordering::Relaxed,
            );
        }
    }

    #[test]
    fn teardown_runs_after_the_retirement_guard_is_released() {
        let retired_runtimes: Arc<Mutex<Vec<Arc<RetirementLockProbe>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let retirement_lock_was_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
        retired_runtimes
            .lock()
            .expect("retirement lock")
            .push(Arc::new(RetirementLockProbe {
                retired_runtimes: Arc::clone(&retired_runtimes),
                retirement_lock_was_free: Arc::clone(&retirement_lock_was_free),
            }));

        sweep_retired_runtimes(&retired_runtimes, &AtomicUsize::new(0), &NoWindowHost);

        assert!(
            retirement_lock_was_free.load(std::sync::atomic::Ordering::Relaxed),
            "CLAP teardown must not run inside the retirement critical section"
        );
        assert!(retired_runtimes.lock().expect("retirement lock").is_empty());
    }

    /// A command-owned instance that answers, from inside its own teardown,
    /// whether the store it came out of was still locked.
    ///
    /// The same probe shape as `RetirementLockProbe`, for the same question:
    /// plugin teardown is third-party code of unbounded duration, and running
    /// it inside a store's critical section parks every concurrent plugin
    /// command for its whole length.
    type ProbeStore = Arc<Mutex<HashMap<String, StoreLockProbe>>>;

    struct StoreLockProbe {
        store: ProbeStore,
        dropped: Arc<std::sync::atomic::AtomicBool>,
        store_lock_was_free: Arc<std::sync::atomic::AtomicBool>,
    }

    impl Drop for StoreLockProbe {
        fn drop(&mut self) {
            self.store_lock_was_free.store(
                self.store.try_lock().is_ok(),
                std::sync::atomic::Ordering::Relaxed,
            );
            self.dropped
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// The seam both plugin stores are drained through
    /// ([`AppState::take_live_plugin_instances`]), probed with a value that
    /// answers from inside its own teardown — a real instance cannot, because
    /// the runtime it holds is the plugin's and has no hook to lend.
    #[test]
    fn taking_a_stores_values_hands_them_back_undropped() {
        let store: ProbeStore = Arc::new(Mutex::new(HashMap::new()));
        let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let store_lock_was_free = Arc::new(std::sync::atomic::AtomicBool::new(false));
        store.lock().expect("probe store lock").insert(
            "command-instance".to_string(),
            StoreLockProbe {
                store: Arc::clone(&store),
                dropped: Arc::clone(&dropped),
                store_lock_was_free: Arc::clone(&store_lock_was_free),
            },
        );

        let taken = {
            let mut guard = store.lock().expect("probe store lock");
            let taken = take_store_values(&mut guard);
            assert!(
                !dropped.load(std::sync::atomic::Ordering::Relaxed),
                "a value dropped inside the drain runs its teardown under the store lock"
            );
            taken
        };

        assert!(store.lock().expect("probe store lock").is_empty());
        drop(taken);

        assert!(
            dropped.load(std::sync::atomic::Ordering::Relaxed),
            "the caller's drop must be what tears the value down"
        );
        assert!(
            store_lock_was_free.load(std::sync::atomic::Ordering::Relaxed),
            "plugin teardown must not run inside the store's critical section"
        );
    }

    #[test]
    fn taking_live_instances_withdraws_each_runtimes_intent_to_process() {
        let state = AppState::default();
        let runtime = Arc::new(SharedHostedPlugin::new(
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                "Live Fixture",
                Vec::new(),
                false,
            )
            .into(),
        ));
        let processing = runtime.processing_gate();
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert(
                "engine-instance".to_string(),
                EnginePluginInstanceData {
                    engine_plugin_id: 41,
                    runtime,
                    name: "Live Fixture".to_string(),
                    parameters: Vec::new(),
                    has_gui: false,
                    chain_kind: DeviceKind::Effect,
                    parameter_events: None,
                    load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
                },
            );
        assert!(
            processing.wants_processing(),
            "the fixture must start wanted, or the withdrawal below proves nothing"
        );

        let instances = state.take_live_plugin_instances(&NoWindowHost);

        assert_eq!(instances.engine_owned.len(), 1);
        assert!(
            processing.has_pending_stop(),
            "a runtime must leave the store with its stop already requested: the audio thread's chance to perform it ends with the scheduler removal that follows"
        );
    }

    /// A retired runtime whose teardown records the thread it ran on.
    fn retired_runtime_recording_teardown(
        state: &AppState,
    ) -> Arc<Mutex<Vec<std::thread::ThreadId>>> {
        let torn_down_on = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&torn_down_on);
        let mut wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "UI-thread teardown fixture",
            Vec::new(),
            false,
        );
        wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
            log.lock()
                .expect("teardown log")
                .push(std::thread::current().id());
        }));
        state.retain_retired_engine_plugin(Arc::new(SharedHostedPlugin::new(wrapper.into())));
        torn_down_on
    }

    /// The sweep is a plugin's teardown — CLAP `deactivate` and `destroy`, VST3
    /// `setActive(false)`, `terminate` and module exit — and both formats bind
    /// it to the main thread, so it runs on the shell's UI thread whichever
    /// thread swept.
    #[test]
    fn a_sweep_tears_released_runtimes_down_on_the_shells_ui_thread() {
        let state = AppState::default();
        let torn_down_on = retired_runtime_recording_teardown(&state);
        let windows = crate::host::plugin_window::testing::DedicatedUiWindowHost::start();

        state.sweep_retired_engine_plugins(&windows);

        assert_ne!(
            windows.thread_id,
            std::thread::current().id(),
            "the fake shell thread must not be this one, or this test proves nothing"
        );
        assert_eq!(
            *torn_down_on.lock().expect("teardown log"),
            [windows.thread_id]
        );
        assert!(state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock")
            .is_empty());
    }

    /// A sweep that cannot reach the UI thread must neither tear the runtime
    /// down where it stands nor lose it: it stays retired for the next sweep.
    #[test]
    fn a_sweep_that_cannot_reach_the_ui_thread_keeps_the_runtime_for_the_next_one() {
        struct Unreachable;
        impl UiThread for Unreachable {
            fn is_ui_thread(&self) -> bool {
                false
            }
            fn run_on_ui_thread(
                &self,
                _task: &Arc<crate::host::ui_thread::UiThreadTask>,
            ) -> Result<(), crate::host::ui_thread::UiThreadError> {
                Err("the shell's UI thread is wedged".to_string().into())
            }
        }
        let state = AppState::default();
        let torn_down_on = retired_runtime_recording_teardown(&state);

        state.sweep_retired_engine_plugins(&Unreachable);

        assert!(
            torn_down_on.lock().expect("teardown log").is_empty(),
            "an unreachable UI thread must not turn into a teardown on this one"
        );
        assert_eq!(
            state
                .retired_engine_plugins
                .lock()
                .expect("retirement lock")
                .len(),
            1,
            "the runtime must still be retired, for the next sweep to free"
        );

        state.sweep_retired_engine_plugins(&NoWindowHost);
        assert_eq!(torn_down_on.lock().expect("teardown log").len(), 1);
    }

    /// A sweep's runtimes are in neither the vec nor running code while the hop
    /// is out, so the count the quit cascade reads has to cover them for exactly
    /// that long: raised across the hop, and back down once the runtimes are
    /// back in the vec (the put-back path) or torn down (the Ok path).
    #[test]
    fn a_runtime_in_a_sweeps_hop_is_counted_until_it_is_back_or_gone() {
        struct ReadsTheCountDuringTheHop<'state> {
            state: &'state AppState,
            seen_during_hop: Mutex<Vec<(usize, usize)>>,
            outcome: Result<(), crate::host::ui_thread::UiThreadError>,
        }
        impl UiThread for ReadsTheCountDuringTheHop<'_> {
            fn is_ui_thread(&self) -> bool {
                false
            }
            fn run_on_ui_thread(
                &self,
                task: &Arc<crate::host::ui_thread::UiThreadTask>,
            ) -> Result<(), crate::host::ui_thread::UiThreadError> {
                self.seen_during_hop.lock().expect("hop log").push((
                    self.state.unreclaimed_retirement_count(),
                    self.state.retired_engine_plugins.lock().expect("vec").len(),
                ));
                if self.outcome.is_ok() {
                    task.run();
                }
                self.outcome.clone()
            }
        }

        for outcome in [Err("the shell is wedged".to_string().into()), Ok(())] {
            let state = AppState::default();
            let torn_down_on = retired_runtime_recording_teardown(&state);
            let ui = ReadsTheCountDuringTheHop {
                state: &state,
                seen_during_hop: Mutex::new(Vec::new()),
                outcome: outcome.clone(),
            };

            state.sweep_retired_engine_plugins(&ui);

            assert_eq!(
                *ui.seen_during_hop.lock().expect("hop log"),
                [(1, 0)],
                "mid-hop the runtime is out of the vec and still counted"
            );
            let kept = usize::from(outcome.is_err());
            assert_eq!(
                state.unreclaimed_retirement_count(),
                kept,
                "after the hop the runtime is counted once, in the vec, or not at all"
            );
            assert_eq!(state.retired_releases_in_flight.load(Ordering::SeqCst), 0);
            let torn_down = torn_down_on.lock().expect("teardown log").len();
            assert_eq!(torn_down, 1 - kept);
        }
    }

    /// Load/unload cycling is what accumulates retirements, so the sweep has to
    /// hold across repeats, not just once.
    ///
    /// The command fixture's CLAP plugin pointer is null, so no real CLAP
    /// teardown runs here: what this pins is the Arc-count logic that decides
    /// *when* teardown is allowed, not the teardown itself.
    #[test]
    fn repeated_retire_and_sweep_cycles_leave_the_retirement_vec_empty() {
        let state = AppState::default();

        for _ in 0..8 {
            let runtime = Arc::new(SharedHostedPlugin::new(
                daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                    "retirement fixture",
                    Vec::new(),
                    false,
                )
                .into(),
            ));
            state.retain_retired_engine_plugin(Arc::clone(&runtime));

            // The scheduler still holds this one, exactly as it does between
            // the queued removal and the audio thread dropping the slot.
            state.sweep_retired_engine_plugins(&NoWindowHost);
            assert_eq!(
                state
                    .retired_engine_plugins
                    .lock()
                    .expect("retirement lock")
                    .len(),
                1,
                "a runtime the scheduler still holds must survive the sweep"
            );

            drop(runtime);
            state.sweep_retired_engine_plugins(&NoWindowHost);
            assert!(
                state
                    .retired_engine_plugins
                    .lock()
                    .expect("retirement lock")
                    .is_empty(),
                "cycling load/unload must not accumulate retired runtimes"
            );
        }
    }

    fn scanned_plugin_with_category(category: &str) -> ScannedPlugin {
        ScannedPlugin {
            id: "scanned-instance".to_string(),
            name: "Scanned Plugin".to_string(),
            vendor: "Vendor".to_string(),
            format: "clap".to_string(),
            category: category.to_string(),
            path: "/plugins/scanned-instance.clap".to_string(),
            version: "1.0.0".to_string(),
            descriptor_id: "com.sourdaw.scanned-instance".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            num_parameters: 0,
            has_custom_ui: false,
            parameters: None,
            parameter_metadata_reason: None,
            capability_metadata_reason: None,
        }
    }

    /// The browser's `"instrument"` category is the one scan answer that must
    /// splice as a generator: nothing else in `from_scanned` reads it, so a
    /// dropped mapping here would leave every instrument replacing its strip's
    /// signal instead of joining it.
    #[test]
    fn an_instrument_registry_entry_splices_as_a_generator() {
        let entry =
            PluginRegistryEntry::from_scanned(&scanned_plugin_with_category("instrument"), None);

        assert_eq!(entry.chain_kind, DeviceKind::Generator);
    }

    /// Every category besides `"instrument"` — a plain effect, a specific
    /// effect type, and the empty string a scan that read no category leaves
    /// behind — must default to `Effect`, or a chain would splice something
    /// other than an instrument as if it produced signal of its own.
    #[test]
    fn an_effect_registry_entry_splices_as_an_effect() {
        for category in ["effect", "reverb", ""] {
            let entry =
                PluginRegistryEntry::from_scanned(&scanned_plugin_with_category(category), None);

            assert_eq!(
                entry.chain_kind,
                DeviceKind::Effect,
                "category '{category}' must not splice as a generator"
            );
        }
    }
}
