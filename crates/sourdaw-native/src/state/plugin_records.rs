use crate::commands::plugins::VettedRegistryEntry;
use crate::host::native_bridge::{PluginControlError, SharedHostedPlugin};
use crate::host::plugin_registry_store::FileFingerprint;
#[cfg(test)]
use crate::state::store_access::locked_or_poisoned;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner::ScannedPlugin;
#[cfg(test)]
use daw_plugin_host::AudioPlugin;
#[cfg(test)]
use daw_plugin_host::HostedRuntime;
use daw_plugin_host::PluginParameter;
use daw_plugin_host::PluginParameterEventQueue;
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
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
pub(super) fn chain_kind_for_category(category: &str) -> DeviceKind {
    if category == "instrument" {
        DeviceKind::Generator
    } else {
        DeviceKind::Effect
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
