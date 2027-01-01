use crate::scheduler::{GraphCommand, CRUMBS_CAPTURE_RESERVE, EFFECT_TABLE_CAPACITY};
use crate::EngineHandle;
use daw_dsp::toaster::transient::TransientShaperError;
use rtrb::{PushError, RingBuffer};

/// Why the engine refused a graph command before it reached the ring.
///
/// Built on the control thread only: every refusal here is decided before a
/// command crosses to the callback, which counts its own refusals and never
/// reports one through this type.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CommandError {
    /// The command ring has no free slot.
    QueueFull,
    /// The effect table already holds [`EFFECT_TABLE_CAPACITY`] entries.
    EffectTableFull,
    /// The captured input already feeds [`CRUMBS_CAPTURE_RESERVE`] consumers.
    CaptureBusFull,
    /// The plugin already receives the captured input.
    CaptureConsumerRegistered { plugin_id: usize },
    /// The retirement reclaimer a grown command channel needs is gone.
    ReclaimerGone,
    /// The callback did not drain the ring while a channel swap waited.
    ChannelSwapStalled,
    /// No built-in effect has this wire name.
    UnknownEffectType(String),
    /// The named built-in sounds notes and cannot sit on the master chain.
    NoteSinkOnMasterChain(&'static str),
    /// No built-in parameter has this wire name.
    UnknownParameter(String),
    /// The built-in body refused the engine's sample rate.
    Builtin(TransientShaperError),
}

impl core::fmt::Display for CommandError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::QueueFull => f.write_str("Audio command queue full"),
            Self::EffectTableFull => write!(
                f,
                "effect-table-full: the engine already holds its maximum of \
                 {EFFECT_TABLE_CAPACITY} native devices and plugins"
            ),
            Self::CaptureBusFull => write!(
                f,
                "capture-bus-full: the engine's captured input already feeds its maximum of \
                 {CRUMBS_CAPTURE_RESERVE} consumers"
            ),
            Self::CaptureConsumerRegistered { plugin_id } => write!(
                f,
                "capture-consumer-registered: plugin {plugin_id} already receives the engine's \
                 captured input"
            ),
            Self::ReclaimerGone => {
                f.write_str("engine-not-running: the retirement reclaimer is gone")
            }
            Self::ChannelSwapStalled => f.write_str(
                "command-queue-full: the engine did not drain its command ring while a channel \
                 swap waited",
            ),
            Self::UnknownEffectType(name) => write!(f, "unknown built-in effect type '{name}'"),
            Self::NoteSinkOnMasterChain(name) => write!(
                f,
                "built-in '{name}' sounds notes and belongs on a track chain, not the master \
                 insert chain"
            ),
            Self::UnknownParameter(name) => write!(f, "unknown built-in parameter '{name}'"),
            Self::Builtin(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for CommandError {}

impl From<TransientShaperError> for CommandError {
    fn from(error: TransientShaperError) -> Self {
        Self::Builtin(error)
    }
}

/// How [`EngineHandle::send_graph_batch`] failed.
///
/// The two variants carry the one fact a caller reporting a whole-or-nothing
/// contract needs: whether anything reached the engine.
#[derive(Debug)]
pub enum GraphBatchError {
    /// The batch was refused whole; nothing was pushed.
    Refused(CommandError),
    /// `pushed` of `total` commands were queued before a push failed.
    ///
    /// Unreachable by construction — admission verifies the whole batch fits
    /// before the first push, and only this handle pushes — but a partial
    /// application must never report itself as either whole or refused.
    Partial {
        pushed: usize,
        total: usize,
        error: CommandError,
    },
}

impl EngineHandle {
    /// Publish one validated batch with all-or-nothing visibility.
    ///
    /// The typed methods below stay the ordinary path; this exists for callers
    /// that validate and build a whole *batch* of commands control-side (the
    /// `AudioGraphBackend` transport). The batch crosses the ring behind a
    /// [`crate::scheduler::GraphCommand::BeginBatch`] fence the audio thread's drain
    /// respects: the callback applies either none of it or all of it between
    /// two rendered blocks, so a live block boundary can never observe half a
    /// topology — a strip without its frame-0 state write, a splice without
    /// its effect registration.
    ///
    /// Ring capacity never bounds an admitted batch: a batch larger than the
    /// ring — or one that finds it congested — reallocates the channel
    /// control-side and hands the engine the new ends through a lock-free
    /// swap fence (see [`EngineHandle::provision_command_channel`]).
    ///
    /// On [`GraphBatchError::Refused`] nothing of the batch was pushed. Only
    /// this handle pushes and only the audio thread pops, so once admission
    /// sees room for fence plus body the pushes cannot fail; the `Partial`
    /// variant exists so that even an impossible failure never reports a
    /// partial application as whole.
    pub fn send_graph_batch(&mut self, ops: Vec<GraphCommand>) -> Result<(), GraphBatchError> {
        self.send_graph_batch_with_headroom(ops, 0)
    }

    /// [`Self::send_graph_batch`], leaving `headroom` slots free behind the
    /// batch for pushes the caller makes immediately afterwards.
    ///
    /// A batch sizes the ring to exactly itself — fence plus body — and then
    /// fills every slot of it, so the next single push onto a ring this batch
    /// provisioned is refused as "queue full" whatever it is. That is a real
    /// outcome, not a theoretical one: the boot ring holds 256, so any batch
    /// from about sixty tracks upwards lands exactly full, and the graph
    /// apply's own follow-up push — the dormant plugin an engine start takes
    /// over — is refused on precisely the projects large enough for a musician
    /// to notice the plugin going silent.
    ///
    /// Reserving is the caller's to ask for, because only the caller knows how
    /// many pushes it is about to make. The reservation changes the provision
    /// arithmetic and nothing else: the batch still pushes fence plus body, so
    /// a caller that asks for headroom it does not use has only made the ring
    /// slightly larger.
    pub fn send_graph_batch_with_headroom(
        &mut self,
        ops: Vec<GraphCommand>,
        headroom: usize,
    ) -> Result<(), GraphBatchError> {
        // Effect-table admission comes before the ring is provisioned, so a
        // batch that cannot fit the shared table never reallocates a channel
        // to carry commands that will be refused one at a time on the way in.
        self.admit_effect_registrations(&ops)
            .map_err(GraphBatchError::Refused)?;
        self.admit_capture_registrations(&ops)
            .map_err(GraphBatchError::Refused)?;

        // The fence occupies a slot of its own alongside the body, and the
        // caller's reservation sits behind both.
        let needed = ops.len() + 1 + headroom;
        if self.command_tx.slots() < needed {
            self.provision_command_channel(needed)
                .map_err(GraphBatchError::Refused)?;
        }

        let total = ops.len();
        if let Err(error) = self.push(GraphCommand::BeginBatch { commands: total }) {
            return Err(GraphBatchError::Refused(error));
        }
        for (pushed, op) in ops.into_iter().enumerate() {
            if let Err(error) = self.push(op) {
                return Err(GraphBatchError::Partial {
                    pushed,
                    total,
                    error,
                });
            }
        }
        Ok(())
    }

    /// Make room for `headroom` single pushes the caller is about to make,
    /// with no batch in front of them.
    ///
    /// The reservation [`Self::send_graph_batch_with_headroom`] makes, for a
    /// caller that pushes outside a batch: a ring a batch left full refuses
    /// the next push as "queue full", so the room is provisioned first. The
    /// audio thread only pops, so room seen here can only grow while this
    /// handle stays borrowed. Nothing holds it once the borrow ends: every
    /// holder of the handle may push, so a caller that pushes under a later
    /// acquisition re-checks [`Self::has_command_headroom`] there.
    ///
    /// Provisioning may wait, boundedly, for the callback to drain the old
    /// ring; a caller must not hold anything else that waits across it.
    pub fn ensure_command_headroom(&mut self, headroom: usize) -> Result<(), CommandError> {
        if self.command_tx.slots() < headroom {
            self.provision_command_channel(headroom)?;
        }
        Ok(())
    }

    /// Whether the ring can take `headroom` more pushes right now. Never
    /// waits: the room only grows while this handle stays borrowed.
    pub fn has_command_headroom(&self, headroom: usize) -> bool {
        self.command_tx.slots() >= headroom
    }

    /// Reallocate the command channel to hold `needed` commands and hand the
    /// audio thread the new ends through a swap fence on the old ring.
    ///
    /// Everything heavy happens on this thread: both new rings are allocated
    /// here, and the callback's part is pointer work — pop the fence (by
    /// construction the old ring's last element, so the old ring is already
    /// drained dry), adopt the new consumer and retirement producer, and hand
    /// the old consumer to the reclaimer. The happens-before is rtrb's own:
    /// the new ends cross inside a command element, so the push that
    /// publishes the fence is the release the adopting pop acquires.
    ///
    /// The retirement ring is co-sized at capacity + 1 — one retirement per
    /// command in the worst case, plus the scheduler's reserved shutdown slot
    /// — preserving the arithmetic behind the boot-time
    /// `RETIREMENT_QUEUE_CAPACITY` at every size, which is what lets the
    /// drain's batch fence never defer an admitted batch for good.
    fn provision_command_channel(&mut self, needed: usize) -> Result<(), CommandError> {
        const SWAP_PUSH_WAIT: std::time::Duration = std::time::Duration::from_secs(1);
        const SWAP_PUSH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(2);

        let capacity = needed.max(self.command_tx.buffer().capacity());
        let (command_tx, command_rx) = RingBuffer::new(capacity);
        let (retired_tx, retired_rx) = RingBuffer::new(capacity + 1);
        self.retired_adoption_tx
            .send(retired_rx)
            .map_err(|_| CommandError::ReclaimerGone)?;

        // The swap fence needs one slot on the old ring. The callback drains
        // the ring every device period, so a full ring frees within
        // milliseconds; one still full after the whole wait means the engine
        // is not draining at all, and the batch refuses rather than blocking
        // the control thread forever. The wait is a wall-clock deadline, not
        // a count of sleeps: a loaded host oversleeps every interval, and a
        // count of them held the caller's engine lock for seconds.
        let mut swap = GraphCommand::SwapCommandChannel {
            commands: command_rx,
            retired_tx,
        };
        let deadline = std::time::Instant::now() + SWAP_PUSH_WAIT;
        loop {
            match self.command_tx.push(swap) {
                Ok(()) => {
                    // Dropping the old producer marks the old ring abandoned,
                    // which is what lets the reclaimer free it once the
                    // callback hands the old consumer over.
                    self.command_tx = command_tx;
                    return Ok(());
                }
                Err(PushError::Full(returned)) => {
                    if std::time::Instant::now() >= deadline {
                        return Err(CommandError::ChannelSwapStalled);
                    }
                    swap = returned;
                    std::thread::sleep(SWAP_PUSH_INTERVAL);
                }
            }
        }
    }

    /// Return to the ledger the slots whose registrations the callback
    /// refused, by diffing the sum of the cumulative `effect_id_collisions`
    /// and `unsupported_effect_additions` counters against the part of that
    /// sum whose slots have already been returned.
    ///
    /// Both are cumulative refusals the callback counts after this ledger
    /// incremented — a colliding id, and a note-sink built-in refused onto
    /// the master chain — so summing them and diffing once is exact: a
    /// cumulative counter's sum with another is itself cumulative.
    ///
    /// Why the diagnostics read is the seam and not a message from the
    /// callback: the command ring runs control → audio, so it cannot carry a
    /// correction for control-side state, while the diagnostics triple buffer
    /// already runs audio → control and the render callback publishes it
    /// every block.
    ///
    /// Every refusal the callback counts was a registration that crossed
    /// [`Self::push`] and incremented the ledger first — only this handle
    /// pushes — so the diff is exact and the ledger returns to the table
    /// population the callback actually holds. The subtraction saturates
    /// anyway: a count the ledger cannot answer can only come from a counter
    /// that drifted, and clamping at zero merely over-grants headroom the
    /// control side re-refuses on the next observation, where a wrap would
    /// grant it out of nothing.
    ///
    /// The baseline of zero at construction misses no refusal: the channel
    /// pair is built in the same spawn as the scheduler that publishes into
    /// it, both ends start zeroed, and one handle owns one pair — a second
    /// handle is a second engine with its own scheduler and its own
    /// refusals.
    pub(super) fn return_refused_effect_slots(&mut self, effect_refusals: u64) {
        let refused = effect_refusals.saturating_sub(self.reconciled_effect_refusals);
        if refused == 0 {
            return;
        }
        self.reconciled_effect_refusals = self.reconciled_effect_refusals.saturating_add(refused);
        self.effect_registrations = self
            .effect_registrations
            .saturating_sub(usize::try_from(refused).unwrap_or(usize::MAX));
    }

    /// How many of the scheduler's effect-table slots this handle's ledger
    /// counts — a prediction reconciled against the callback's refusals. See
    /// [`EngineHandle::effect_registrations`].
    pub const fn registered_effect_count(&self) -> usize {
        self.effect_registrations
    }

    /// Refuse now if the shared effect table has no room for `additional`
    /// more registrations.
    ///
    /// A producer that has other state to set up — a plugin instance to keep
    /// in a side map — calls this *before* it
    /// registers any of it, so a full table is reported as an `Err` the user
    /// sees rather than as a registration that appears to succeed and then
    /// dies on the callback. [`EngineHandle::push`] enforces the same ceiling
    /// unconditionally, so skipping this call cannot let a registration past;
    /// it only costs the caller the cleanup it now has to unwind.
    ///
    /// `additional` comes from the caller, so the sum is checked rather than
    /// added: a release build wraps a large request back under the ceiling and
    /// admits it. An overflowing request is a request the table can never hold,
    /// so it reads as the refusal it is.
    pub fn ensure_effect_table_headroom(&self, additional: usize) -> Result<(), CommandError> {
        let requested = self
            .effect_registrations
            .checked_add(additional)
            .ok_or(CommandError::EffectTableFull)?;
        if requested > EFFECT_TABLE_CAPACITY {
            return Err(CommandError::EffectTableFull);
        }
        Ok(())
    }

    /// Walk `ops` in the order the callback will apply them and refuse the
    /// batch if it would ever push the shared effect table past capacity.
    ///
    /// Order matters and netting does not: a batch that retires a device and
    /// registers another fits at capacity, while one that registers first does
    /// not, and the callback applies the batch in exactly this order. Pure
    /// check — [`EngineHandle::push`] commits each delta as its command goes
    /// onto the ring, so counting here as well would double the ledger.
    fn admit_effect_registrations(&self, ops: &[GraphCommand]) -> Result<(), CommandError> {
        let mut count = self.effect_registrations;
        for op in ops {
            match op.effect_table_delta() {
                delta if delta > 0 => {
                    if count + delta as usize > EFFECT_TABLE_CAPACITY {
                        return Err(CommandError::EffectTableFull);
                    }
                    count += delta as usize;
                }
                delta if delta < 0 => count = count.saturating_sub(delta.unsigned_abs()),
                _ => {}
            }
        }
        Ok(())
    }

    /// Walk `ops` the same way and refuse the batch if it would put the input
    /// bus past its reserve, or register an id the bus already carries.
    ///
    /// `GraphCommand` and [`EngineHandle::send_graph_batch`] are both public,
    /// so a batch is a second door onto the bus beside
    /// [`EngineHandle::register_capture_consumer`]. This walk exists for the
    /// same reason [`EngineHandle::admit_effect_registrations`] does: whole-batch
    /// admission, so a batch that would overflow the bus partway through is
    /// refused whole by [`EngineHandle::send_graph_batch`] rather than
    /// reported as [`GraphBatchError::Partial`] once some of it already
    /// reached the ring.
    ///
    /// Order matters and netting does not, for the reason given on
    /// [`EngineHandle::admit_effect_registrations`]; the walk carries the
    /// batch's own unregistrations and removals so a batch that frees a slot
    /// before reusing it is admitted, exactly as the callback will apply it.
    fn admit_capture_registrations(&self, ops: &[GraphCommand]) -> Result<(), CommandError> {
        let mut held = self.capture_consumers.clone();
        for op in ops {
            match capture_ledger_effect(op) {
                Some(CaptureLedgerEffect::Register(id)) => {
                    if held.contains(&id) {
                        return Err(CommandError::CaptureConsumerRegistered { plugin_id: id });
                    }
                    if held.len() >= CRUMBS_CAPTURE_RESERVE {
                        return Err(CommandError::CaptureBusFull);
                    }
                    held.push(id);
                }
                Some(CaptureLedgerEffect::Release(id)) => {
                    if let Some(slot) = held.iter().position(|current| *current == id) {
                        held.swap_remove(slot);
                    }
                }
                None => {}
            }
        }
        Ok(())
    }

    /// The one route onto the command ring, and with it the one place the
    /// effect-table ledger and the capture ledger are kept.
    ///
    /// Both ceilings are enforced here rather than pushed past — the effect
    /// table's and the input bus's. The audio thread's own refusal is a counter
    /// it cannot return to anyone, so past this point the instance is loaded,
    /// reports success, and passes dry audio forever with nothing saying it was
    /// refused.
    ///
    /// [`Self::send_graph_batch`] admits both ledgers whole before it pushes
    /// anything, so a batch that would overflow either one is refused whole
    /// rather than reported as [`GraphBatchError::Partial`] after part of it
    /// already crossed the ring. The effect-table pre-check belongs to the
    /// caller that builds other state before it pushes — a plugin instance —
    /// not to the typed method: [`Self::ensure_effect_table_headroom`] has to
    /// run before that id and that instance exist, so `commands/plugins.rs` is
    /// the route that calls it today, ahead of [`Self::reserve_plugin_id`].
    /// [`Self::add_plugin_with_id`] and
    /// [`Self::add_hosted_plugin`] push straight through with no check
    /// of their own, exactly as [`Self::register_capture_consumer`] does;
    /// all three rely on this push as the ceiling, regardless of whether a
    /// caller checked first.
    pub(super) fn push(&mut self, command: GraphCommand) -> Result<(), CommandError> {
        let delta = command.effect_table_delta();
        if delta > 0 && self.effect_registrations + delta as usize > EFFECT_TABLE_CAPACITY {
            return Err(CommandError::EffectTableFull);
        }
        // Read before the command is moved onto the ring, applied only once it
        // is: both ledgers follow what actually crossed. Every route onto the
        // ring passes here, including `send_graph_batch`, so a batch cannot
        // move the callback's bus without the ledger seeing it.
        let capture_effect = capture_ledger_effect(&command);
        if let Some(CaptureLedgerEffect::Register(id)) = capture_effect {
            if self.capture_consumers.contains(&id) {
                return Err(CommandError::CaptureConsumerRegistered { plugin_id: id });
            }
            if self.capture_consumers.len() >= CRUMBS_CAPTURE_RESERVE {
                return Err(CommandError::CaptureBusFull);
            }
        }
        self.command_tx
            .push(command)
            .map_err(|_| CommandError::QueueFull)?;
        match capture_effect {
            // The refusals above proved the id absent and the reserve unspent,
            // so this never duplicates an entry nor grows past the capacity
            // the vector was built with.
            Some(CaptureLedgerEffect::Register(id)) => {
                self.capture_consumers.push(id);
                // Every route onto the ring passes here, so this is the one
                // place a consumer's arrival is known, and a registration
                // that was refused above never reaches it. The owner thread
                // opens once per active holder period; additional consumers
                // share the existing capture and its refusal, if any.
                self.request_capture_open();
            }
            Some(CaptureLedgerEffect::Release(id)) => self.prune_capture_consumer(id),
            None => {}
        }
        if delta >= 0 {
            self.effect_registrations += delta as usize;
        } else {
            // Saturating for the floor alone, and the floor is not where the
            // risk is. Every retirement is conditional on the callback finding
            // its target (see [`GraphCommand::effect_table_delta`]), and one
            // that finds nothing leaves the ledger at N-1 while the table
            // stays at N: the drift *grants* headroom that does not exist, so
            // the next registration is admitted here and then refused silently
            // on the callback — the exact failure this ledger removes. What
            // keeps the two in step is the precondition on the sender, not
            // this subtraction: a retirement is only ever sent for a target
            // already resolved against the project the sender holds.
            self.effect_registrations = self
                .effect_registrations
                .saturating_sub(delta.unsigned_abs());
        }
        Ok(())
    }
}

/// The effect a command finally drops, if it drops one.
///
/// These are exactly the commands [`GraphCommand::effect_table_delta`] scores
/// `-1`: the ones whose target the scheduler removes from the effect table
/// rather than merely detaching, and so the ones whose target it also prunes
/// off the input bus. The control-side capture ledger tracks that set, because
/// an id left on it after its plugin went would refuse a later registration
/// the callback would have taken.
fn final_dropped_effect_id(command: &GraphCommand) -> Option<usize> {
    match command {
        GraphCommand::RemovePlugin(id) => Some(*id),
        GraphCommand::RemoveTrackDeviceRetired { effect_id, .. }
        | GraphCommand::RemoveBusDeviceRetired { effect_id, .. } => Some(*effect_id),
        _ => None,
    }
}

/// What a command does to the capture ledger once it reaches the ring.
enum CaptureLedgerEffect {
    Register(usize),
    Release(usize),
}

/// Classify a command for the capture ledger.
///
/// One classifier, read twice: [`EngineHandle::push`] applies it to what
/// crossed, and [`EngineHandle::admit_capture_registrations`] replays it over a
/// batch before any of it does. A command that moves the callback's bus and is
/// missing here moves it behind the ledger's back, which is the whole failure
/// this classification exists to prevent.
fn capture_ledger_effect(command: &GraphCommand) -> Option<CaptureLedgerEffect> {
    match command {
        GraphCommand::RegisterCaptureConsumer(id) => Some(CaptureLedgerEffect::Register(*id)),
        GraphCommand::UnregisterCaptureConsumer(id) => Some(CaptureLedgerEffect::Release(*id)),
        other => final_dropped_effect_id(other).map(CaptureLedgerEffect::Release),
    }
}
