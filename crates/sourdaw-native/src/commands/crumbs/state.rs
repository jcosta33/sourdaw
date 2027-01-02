//! The Crumbs instance model: instance identity and incarnations, the
//! slot-carried recording holder, and where a command write goes (the live
//! ring when attached, the parked table while dormant). State owns storage and
//! structural movement only; `recording` owns the take lifecycle and `attach`
//! owns engine-slot transitions. It acquires no lock and never touches the
//! engine.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::host::native_bridge::{
    CrumbsCommandSender, CrumbsSlotLifetime, NativeCrumbsCommand, NativeTakeSession,
    PendingRecordingCommit, RecordBufferPair,
};
use daw_dsp::crumbs::engine::CrumbsMetering;
use daw_dsp::crumbs::sample::SampleData;
use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode, CrumbsParam, SampleId};
use rtrb::Producer;

use super::errors::CrumbsRefusal;

// ── Crumbs State ──────────────────────────────────────────────────────

/// Where one instance's audio side lives.
///
/// The engine starts lazily, on the first graph batch, and the panel can be
/// opened long before the first play. An instance created then is dormant
/// rather than refused: it parks the panel's writes command-side and takes
/// its rings on the engine [`attach_dormant_crumbs`] finds.
pub enum CrumbsEngineSlot {
    /// Registered detached under this plugin id. Only accepted takes acquire
    /// the input bus; this payload owns the slot's control and handback rings.
    ///
    /// Detached is where the instance waits until a strip chain borrows it:
    /// `commands::graph` splices a `builtin-crumbs` device onto this very
    /// plugin id, so the pads sound inside that track's fader, pan, mute,
    /// inserts and sends. Homed on the master insert chain instead — which is
    /// what `AddPlugin` does — they would sound outside every one of them, and
    /// taking the device off the strip would leave the sampler rendering over
    /// the whole mix.
    ///
    /// Waiting, not idle: the engine renders the slot every callback while it
    /// waits, into scratch it discards, because the slot's process call is what
    /// drains the rings this side writes into
    /// ([`register_crumbs_slot`]).
    Attached {
        plugin_id: usize,
        ends: CrumbsInstanceEnds,
    },
    /// Created before the engine ran; holds the writes the slot will read on
    /// its first pass.
    Dormant(DormantCrumbsWrites),
}

/// What the panel set before an engine existed to hear it.
///
/// State, not a queue: a knob drag sends a value every animation frame, and a
/// buffer of gestures would either overflow or replay a drag the engine has no
/// reason to hear. Only the value the panel settled on matters, so each write
/// overwrites the one it supersedes and nothing here can grow with time.
#[derive(Default)]
pub struct DormantCrumbsWrites {
    /// Last write per parameter. `CrumbsParam` is `Copy` and `Eq` but not
    /// `Hash`, so the table is a vector searched in place; it is bounded by
    /// the parameter count.
    pub(super) params: Vec<(CrumbsParam, f32)>,
    pub(super) recording: CrumbsRecordingState,
    pub(super) active_sample: Option<SampleId>,
}

/// The command-side ends of one instance's rings.
pub struct CrumbsInstanceEnds {
    pub(super) command_tx: CrumbsCommandSender,
    /// Receives committed takes from the audio thread (O(1) engine handoff,
    /// ledger #568); drained by drain_pending_recording_commits off-thread.
    pub(super) commit_rx: rtrb::Consumer<PendingRecordingCommit>,
    /// Returns emptied record-buffer pairs to the audio thread for reuse.
    pub(super) recycle_tx: Producer<RecordBufferPair>,
    pub(super) retired_take_rx: rtrb::Consumer<Arc<NativeTakeSession>>,
    pub(super) lifetime: Arc<CrumbsSlotLifetime>,
    pub(super) recording: CrumbsRecordingState,
    pub(super) pending_recycle: Option<RecordBufferPair>,
}

/// The slot-side ends of the same rings, handed to the audio thread with the
/// slot they belong to.
pub struct CrumbsSlotEnds {
    pub(super) command_rx: rtrb::Consumer<NativeCrumbsCommand>,
    pub(super) commit_tx: rtrb::Producer<PendingRecordingCommit>,
    pub(super) recycle_rx: rtrb::Consumer<RecordBufferPair>,
    pub(super) retired_take_tx: rtrb::Producer<Arc<NativeTakeSession>>,
    pub(super) lifetime: Arc<CrumbsSlotLifetime>,
}

/// One instance's rings: the command feed the slot drains, and the
/// commit-handoff pair (ledger #568) that returns takes and recycles their
/// buffers. Allocated at registration, never before — a dormant instance has
/// no reader for a ring, and a ring nobody drains is a ring that overflows.
pub(super) fn new_crumbs_rings() -> (CrumbsInstanceEnds, CrumbsSlotEnds) {
    let (command_tx, command_rx) = rtrb::RingBuffer::new(128);
    let (commit_tx, commit_rx) = rtrb::RingBuffer::new(2);
    let (recycle_tx, recycle_rx) = rtrb::RingBuffer::new(2);
    let (retired_take_tx, retired_take_rx) = rtrb::RingBuffer::new(2);
    let lifetime = Arc::new(CrumbsSlotLifetime::default());
    (
        CrumbsInstanceEnds {
            command_tx: CrumbsCommandSender::new(command_tx),
            commit_rx,
            recycle_tx,
            retired_take_rx,
            lifetime: Arc::clone(&lifetime),
            recording: CrumbsRecordingState::default(),
            pending_recycle: None,
        },
        CrumbsSlotEnds {
            command_rx,
            commit_tx,
            recycle_rx,
            retired_take_tx,
            lifetime,
        },
    )
}

pub struct PendingSampleMirror {
    pub id: SampleId,
    pub data: Arc<SampleData>,
    pub target_pad: Option<u8>,
}

pub struct CrumbsInstanceData {
    pub samples: HashMap<SampleId, Arc<SampleData>>,
    pub metering: Arc<CrumbsMetering>,
    pub engine_slot: CrumbsEngineSlot,
    pub next_sample_id: SampleId,
    /// Engine-mirror entries (AddSample + AssignRecordedSample/SetActiveSample)
    /// a full command ring refused; retried at the top of every drain
    /// (PR #579 review). An entry leaves only once both halves land, so a
    /// selection/pad assignment the ring refuses is retried rather than lost.
    /// Retries are idempotent: AddSample uses set() with the same id and data.
    pub pending_mirror: Vec<PendingSampleMirror>,
}

pub(super) struct CrumbsRecordingState {
    pub(super) incarnation: u64,
    pub(super) revisions: Arc<AtomicU64>,
    pub(super) mode: Option<CrumbsMode>,
    pub(super) take: Option<Arc<NativeTakeSession>>,
}
impl Default for CrumbsRecordingState {
    fn default() -> Self {
        Self {
            incarnation: next_incarnation(),
            revisions: Arc::new(AtomicU64::new(0)),
            mode: None,
            take: None,
        }
    }
}

impl CrumbsInstanceData {
    pub(super) fn recording(&self) -> &CrumbsRecordingState {
        match &self.engine_slot {
            CrumbsEngineSlot::Attached { ends, .. } => &ends.recording,
            CrumbsEngineSlot::Dormant(writes) => &writes.recording,
        }
    }
    pub(super) fn recording_mut(&mut self) -> &mut CrumbsRecordingState {
        match &mut self.engine_slot {
            CrumbsEngineSlot::Attached { ends, .. } => &mut ends.recording,
            CrumbsEngineSlot::Dormant(writes) => &mut writes.recording,
        }
    }
    /// Send an ordinary engine command or a parked parameter write.
    ///
    /// Attached, that is the command ring. Dormant, it is the parked-write
    /// table: the engine reads this state on the slot's first pass, so a
    /// write made before play lands exactly as one made after it.
    pub(super) fn send(&mut self, command: CrumbsCommand) -> Result<(), CrumbsRefusal> {
        let mode = match &command {
            CrumbsCommand::SetMode(mode) => Some(*mode),
            _ => None,
        };
        match &mut self.engine_slot {
            CrumbsEngineSlot::Attached { ends, .. } => ends
                .command_tx
                .push(command)
                .map_err(|_| CrumbsRefusal::CommandQueueFull)?,
            CrumbsEngineSlot::Dormant(writes) => writes.record(command)?,
        }
        if let Some(mode) = mode {
            self.recording_mut().mode = Some(mode);
        }
        Ok(())
    }
}

impl DormantCrumbsWrites {
    /// Park a write, or refuse a gesture only a running audio thread can
    /// answer.
    ///
    /// A note would sound nothing and an armed take would capture nothing,
    /// both silently and both while the panel reports the gesture as taken,
    /// so those refuse where the panel can report them. Anything not parked
    /// here is refused for that reason.
    fn record(&mut self, command: CrumbsCommand) -> Result<(), CrumbsRefusal> {
        match command {
            CrumbsCommand::SetParam { param, value } => {
                match self.params.iter_mut().find(|(held, _)| *held == param) {
                    Some(held) => held.1 = value,
                    None => self.params.push((param, value)),
                }
                Ok(())
            }
            CrumbsCommand::SetMode(mode) => {
                self.recording.mode = Some(mode);
                Ok(())
            }
            CrumbsCommand::SetActiveSample(id) => {
                self.active_sample = Some(id);
                Ok(())
            }
            // The command-side sample map is the authority on what the
            // instance holds and already carries the data; the engine's pool
            // is filled from it at attach.
            CrumbsCommand::AddSample { .. } => Ok(()),
            CrumbsCommand::AssignRecordedSample { .. } => Err(CrumbsRefusal::EngineNotRunning),
            _ => Err(CrumbsRefusal::EngineNotRunning),
        }
    }
}

fn push_mirror_entry(command_tx: &mut CrumbsCommandSender, entry: &PendingSampleMirror) -> bool {
    if command_tx
        .push(CrumbsCommand::AddSample {
            id: entry.id,
            data: Arc::clone(&entry.data),
        })
        .is_err()
    {
        return false;
    }
    let selection = match entry.target_pad {
        Some(pad_index) => CrumbsCommand::AssignRecordedSample {
            pad_index,
            sample_id: entry.id,
        },
        None => CrumbsCommand::SetActiveSample(entry.id),
    };
    command_tx.push(selection).is_ok()
}

/// Complete any recording commits the audio thread handed off (ledger
/// #568): clone the take into a SampleData HERE (off the RT thread), mirror
/// it into the engine pool through the command ring (AddSample +
/// AssignRecordedSample), register it in
/// the command-side sample map, and recycle the emptied buffers. Called
/// from the recording and polling command handlers; a pending commit at
/// destroy time is simply dropped with the instance.
///
/// A dormant instance has no slot handing takes back and no ring to mirror
/// through, so there is nothing here to do until it attaches.
pub fn drain_pending_recording_commits(instance: &mut CrumbsInstanceData) {
    if instance
        .recording()
        .take
        .as_ref()
        .is_some_and(|take| !take.complete.load(Ordering::Acquire))
    {
        return;
    }
    let CrumbsInstanceData {
        samples,
        engine_slot,
        next_sample_id,
        pending_mirror,
        ..
    } = instance;
    let CrumbsEngineSlot::Attached { ends, .. } = engine_slot else {
        return;
    };

    // Retry mirror pushes that previously hit a full command ring (oldest
    // first). Stop at the first still-full ring; later entries retry on the
    // next drain call.
    while let Some(entry) = pending_mirror.first() {
        if !push_mirror_entry(&mut ends.command_tx, entry) {
            return;
        }
        pending_mirror.remove(0);
    }

    while let Ok(commit) = ends.commit_rx.pop() {
        let PendingRecordingCommit {
            mut left,
            mut right,
            sample_rate,
            target_pad,
        } = commit;
        let sample = Arc::new(SampleData::from_stereo(
            left.clone(),
            right.clone(),
            sample_rate,
        ));
        let id = *next_sample_id;
        *next_sample_id += 1;
        samples.insert(id, Arc::clone(&sample));
        // Mirror into the engine. A full command ring must not lose the
        // mirror (the sample map above already holds the take): queue it in
        // pending_mirror, retried at the top of this drain.
        let entry = PendingSampleMirror {
            id,
            data: sample,
            target_pad: Some(target_pad),
        };
        if !pending_mirror.is_empty() || !push_mirror_entry(&mut ends.command_tx, &entry) {
            pending_mirror.push(entry);
        }
        left.clear();
        right.clear();
        let _ = ends.recycle_tx.push((left, right));
    }
}

/// Whether any Crumbs instance currently holds an incomplete recording take.
pub(crate) fn has_active_recording(crumbs: &CrumbsState) -> bool {
    let instances = crumbs
        .instances
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    instances.values().any(|instance| {
        instance
            .recording()
            .take
            .as_ref()
            .is_some_and(|take| !take.complete.load(Ordering::Acquire))
    })
}

#[cfg(test)]
pub(crate) fn insert_active_take_for_test(
    crumbs: &CrumbsState,
    instance_id: &str,
) -> Arc<NativeTakeSession> {
    let take = Arc::new(NativeTakeSession::new(
        instance_id.to_string(),
        1,
        1,
        Arc::new(AtomicU64::new(0)),
        Arc::new(CrumbsSlotLifetime::default()),
        std::sync::Weak::<crate::events::NoopEventSink>::new(),
    ));
    let mut writes = DormantCrumbsWrites::default();
    writes.recording.take = Some(Arc::clone(&take));
    let instance = CrumbsInstanceData {
        samples: HashMap::new(),
        metering: Arc::new(CrumbsMetering::default()),
        engine_slot: CrumbsEngineSlot::Dormant(writes),
        next_sample_id: 1,
        pending_mirror: Vec::new(),
    };
    crumbs
        .instances
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(instance_id.to_string(), instance);
    take
}

/// Managed state for crumbs instances.
pub struct CrumbsState {
    pub instances: Arc<Mutex<HashMap<String, CrumbsInstanceData>>>,
    #[cfg(test)]
    before_engine_lock: Mutex<Option<std::sync::mpsc::SyncSender<()>>>,
}

impl Default for CrumbsState {
    fn default() -> Self {
        Self {
            instances: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(test)]
            before_engine_lock: Mutex::new(None),
        }
    }
}

#[cfg(test)]
impl CrumbsState {
    /// Rendezvous with one create immediately before it takes the engine mutex.
    /// Test-only and per state, so parallel tests cannot observe each other.
    pub(super) fn observe_next_create_before_engine_lock(&self) -> std::sync::mpsc::Receiver<()> {
        let (reached_tx, reached_rx) = std::sync::mpsc::sync_channel(0);
        let previous = self
            .before_engine_lock
            .lock()
            .expect("create observer lock should be available")
            .replace(reached_tx);
        assert!(previous.is_none(), "only one create observer may be armed");
        reached_rx
    }

    pub(super) fn notify_create_before_engine_lock(&self) {
        let observer = self
            .before_engine_lock
            .lock()
            .expect("create observer lock should be available")
            .take();
        if let Some(observer) = observer {
            observer
                .send(())
                .expect("create observer receiver should remain alive");
        }
    }
}

static NEXT_INCARNATION: AtomicU64 = AtomicU64::new(1);
fn next_incarnation() -> u64 {
    NEXT_INCARNATION.fetch_add(1, Ordering::Relaxed)
}

/// The slot contents a retired engine hands off: the take session the audio
/// thread had handed to it, and the command-side ends and mirrors that must
/// survive until the replacement engine attaches. `attach` produces this
/// record and `recording` materialises it; its fields are visible to the
/// crumbs subtree only.
pub(crate) struct DrainedCrumbsWork {
    pub(super) instance_id: String,
    pub(super) incarnation: u64,
    pub(super) ends: CrumbsInstanceEnds,
    pub(super) take: Option<Arc<NativeTakeSession>>,
    pub(super) _mirrors: Vec<PendingSampleMirror>,
    pub(super) _recycle: Option<RecordBufferPair>,
}

pub(super) fn retry_one_mirror(instance: &mut CrumbsInstanceData) {
    let CrumbsEngineSlot::Attached { ends, .. } = &mut instance.engine_slot else {
        return;
    };
    if let Some(entry) = instance.pending_mirror.first() {
        if push_mirror_entry(&mut ends.command_tx, entry) {
            instance.pending_mirror.remove(0);
        }
    }
    if let Some(pair) = ends.pending_recycle.take() {
        if let Err(rtrb::PushError::Full(pair)) = ends.recycle_tx.push(pair) {
            ends.pending_recycle = Some(pair);
        }
    }
}
