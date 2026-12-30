//! Draining the command ring and retiring what a drained command gave up.

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::engine::AudioScheduler;
use rtrb::PushError;

impl AudioScheduler {
    /// Process pending UI commands lock-free on the audio thread.
    ///
    /// Commands arrive two ways and the drain honours both:
    ///
    /// - Loose commands (the typed [`crate::EngineHandle`] methods) apply as
    ///   they become visible, one at a time.
    /// - A batch published behind a [`GraphCommand::BeginBatch`] fence applies
    ///   all-or-nothing: until every command the fence announces is visible
    ///   *and* the retirement ring can absorb one retirement per command, none
    ///   of it applies and the block renders the pre-batch graph. Retirement
    ///   backpressure therefore suspends a drain only at batch boundaries,
    ///   never inside one.
    #[inline]
    pub fn update_graph(&mut self) {
        self.forget_spared_pedal_presses();
        self.drain_commands();
        // After the drain rather than inside it, and before anything renders:
        // a clear and the batch that rewrites what it took out arrive
        // together, so only the store the whole drain leaves behind can tell a
        // release that was deleted from one that merely moved.
        self.settle_stripped_note_offs();
        // After the settlement, for the same after-the-drain reason: every
        // release trigger this drain carried is answered here, for exactly the
        // devices the drain has left receiving a block. A trigger that paid at
        // its own command instead could have its note-offs taken away by any
        // later command in the same drain — a bypass, a teardown — whose arm
        // discards `pending_midi` unread with the sounding bits already
        // spent. See [`Self::pay_owed_releases`].
        self.pay_owed_live_releases();
        self.pay_owed_releases();
        self.pay_owed_pedal_lifts();
        // The drain-end edges decided the player's claim from what is queued
        // now, so what the render pushes must not shed a press among it.
        self.spare_queued_pedal_presses();
        self.flush_chase_banks();
        // After the drain rather than inside it: a batch that adds a bus, its
        // devices and every send into it passes through states no mix should
        // ever be aligned against, and re-aiming per command would also make a
        // project-sized batch quadratic.
        if self.pdc_dirty {
            self.pdc_dirty = false;
            self.recompute_compensation();
        }
    }

    /// Apply everything the command ring is holding, up to the first refusal
    /// the retirement ring forces.
    pub(in crate::scheduler) fn drain_commands(&mut self) {
        if !self.flush_pending_retirement() {
            return;
        }

        loop {
            if let Some(commands) = self.pending_batch {
                if !self.batch_ready(commands) {
                    return;
                }
                self.pending_batch = None;
                for _ in 0..commands {
                    // batch_ready proved the whole batch visible, so an empty
                    // pop can only mean the batch has ended.
                    let Ok(cmd) = self.command_rx.pop() else {
                        break;
                    };
                    // batch_ready reserved a retirement slot per command, so
                    // the drain cannot suspend inside the batch.
                    let retire_ok = self.apply_and_retire(cmd);
                    debug_assert!(retire_ok, "batch_ready reserved retirement slots");
                }
                // Counted only here, after the whole fenced body applied: the
                // progress echo's `batches_applied` must never number a batch
                // the graph has not fully absorbed.
                self.batches_applied = self.batches_applied.saturating_add(1);
                continue;
            }

            let Ok(cmd) = self.command_rx.pop() else {
                return;
            };
            match cmd {
                GraphCommand::BeginBatch { commands } => {
                    self.pending_batch = Some(commands);
                }
                cmd => {
                    if !self.apply_and_retire(cmd) {
                        return;
                    }
                }
            }
        }
    }

    /// Whether a fenced batch can apply in full right now: every announced
    /// command is visible on the command ring, and the retirement ring can
    /// take one retirement per command while keeping the reserved shutdown
    /// slot. Both bounds are what the control side provisioned for
    /// ([`crate::EngineHandle::send_graph_batch`] co-sizes the rings at
    /// capacity and capacity + 1), so a deferral here is transient — the
    /// producer finishes its push, the reclaimer frees slots on its next poll
    /// — never a livelock.
    pub(in crate::scheduler) fn batch_ready(&self, commands: usize) -> bool {
        let command_rx = &self.command_rx;
        debug_assert!(
            command_rx.buffer().capacity() >= commands
                && self.retired_tx.buffer().capacity() > commands,
            "a fenced batch must fit the rings it was admitted against"
        );
        command_rx.slots() >= commands && self.retired_tx.slots() > commands
    }

    /// Apply one command and hand any retirement off the callback thread.
    /// Returns `false` when the retirement ring could not take it; the caller
    /// stops draining and the held retirement flushes first next callback.
    pub(in crate::scheduler) fn apply_and_retire(&mut self, cmd: GraphCommand) -> bool {
        self.pdc_dirty |= cmd.dirties_compensation();
        match self.apply_command(cmd) {
            Some(retired) => self.retire(retired),
            None => true,
        }
    }
}

impl AudioScheduler {
    pub(in crate::scheduler) fn flush_pending_retirement(&mut self) -> bool {
        let Some(retired) = self.pending_retirement.take() else {
            return true;
        };

        self.retire(retired)
    }

    pub(in crate::scheduler) fn retire(&mut self, retired: RetiredGraphObjects) -> bool {
        if self.retired_tx.slots() <= 1 {
            self.pending_retirement = Some(retired);
            return false;
        }

        match self.retired_tx.push(retired) {
            Ok(()) => true,
            Err(PushError::Full(retired)) => {
                self.pending_retirement = Some(retired);
                false
            }
        }
    }
}
