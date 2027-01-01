use super::CommandError;
use crate::audio_thread::{
    self, AudioThreadError, CaptureCompletionService, CapturePeriodObservation,
};
use crate::engine_events::engine_event_channel;
use crate::scheduler::{GraphCommand, CRUMBS_CAPTURE_RESERVE};
use crate::EngineHandle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

impl EngineHandle {
    /// Arm retrospective audio retention for exactly one track.
    ///
    /// Allocates about sixty seconds of storage on this thread at the running
    /// stream's sample rate. A later arm replaces the previous target. A
    /// `channels` outside
    /// [`crate::retrospective::RETROSPECTIVE_CHANNEL_RANGE`] disarms instead.
    ///
    /// Opens the input after a successful arm so the capture callback runs —
    /// and fills the ring — before any record consumer registers. Without
    /// this open, pre-record audio never reaches
    /// [`crate::retrospective::RetrospectiveWriter::write_block`].
    pub fn arm_retrospective_capture(&mut self, track_id: usize, channels: usize) {
        if crate::retrospective::RETROSPECTIVE_CHANNEL_RANGE.contains(&channels) {
            self.prepare_capture_period();
        }
        self.retrospective.arm(track_id, self.sample_rate, channels);
        if self.retrospective.target_track_id().is_some() {
            self.request_capture_open();
        } else {
            self.close_unused_capture();
        }
    }

    fn prepare_capture_period(&mut self) {
        if self.capture_period_requested {
            return;
        }
        if self.capture_period_used {
            let (events_tx, events_rx) = engine_event_channel();
            let (control, writer) = crate::retrospective::retrospective_capture();
            let latency = audio_thread::new_input_latency_slot();
            let refusal = audio_thread::new_capture_refusal_slot();
            self.retired_capture_events.push((
                std::mem::replace(&mut self.capture_events, events_rx),
                std::mem::replace(&mut self.capture_refusal, Arc::clone(&refusal)),
            ));
            self.input_latency_frames = Arc::clone(&latency);
            self.retrospective = control;
            self.capture_period_revoked = Arc::new(AtomicBool::new(false));
            self.capture_period = CapturePeriodObservation::new();
            self.audio_thread
                .prepare_capture(audio_thread::CapturePeriod {
                    events: events_tx,
                    latency,
                    refusal,
                    retrospective: writer,
                    revoked: Arc::clone(&self.capture_period_revoked),
                    observation: self.capture_period.clone(),
                });
        }
        self.capture_period_used = false;
    }

    pub(super) fn request_capture_open(&mut self) {
        if self.capture_period_requested {
            return;
        }
        self.prepare_capture_period();
        self.capture_period_used = true;
        self.capture_period_requested = true;
        self.audio_thread.request_capture_open();
    }

    /// Stop retrospective retention and release its input holder. Accepted
    /// recording consumers keep capture open until their own final release.
    pub fn disarm_retrospective_capture(&mut self) {
        self.retrospective.disarm();
        self.close_unused_capture();
    }

    /// The admitted timeline graph holds capture while any track monitors it.
    pub fn set_timeline_input_monitoring(&mut self, enabled: bool) {
        self.timeline_monitors_input = enabled;
        if enabled {
            self.request_capture_open();
        } else {
            self.close_unused_capture();
        }
    }

    pub fn timeline_input_monitor_ready(&self) -> bool {
        if !self.timeline_monitors_input {
            return false;
        }
        let period = self.capture_period.snapshot();
        self.capture_period.monitor_ready() && !period.closed && period.failure.is_none()
    }

    fn close_unused_capture(&mut self) {
        if !self.capture_period_requested
            || !self.capture_consumers.is_empty()
            || self.timeline_monitors_input
            || self.retrospective.target_track_id().is_some()
        {
            return;
        }
        // Revoke before a later registration can render, even while the
        // owner is still opening or closing this period's device.
        self.capture_period_revoked.store(true, Ordering::Release);
        self.capture_period_requested = false;
        // An in-flight old reader may still publish; detach its slot.
        self.input_latency_frames = audio_thread::new_input_latency_slot();
        self.audio_thread.request_capture_close();
    }

    /// The track id last passed to [`Self::arm_retrospective_capture`], if
    /// still armed from this side.
    pub fn retrospective_capture_target(&self) -> Option<usize> {
        self.retrospective.target_track_id()
    }

    /// Feed a native plugin the audio the input device captures, block by
    /// block, alongside the graph audio it already renders.
    ///
    /// Refused before the command crosses the ring — by [`Self::push`], which
    /// holds the ceiling for every route onto it — when the bus is full or
    /// already carries this id. The callback refuses on the same two
    /// conditions but can only count its refusal, and a consumer that was
    /// never registered is indistinguishable from one whose input is silent.
    ///
    /// The plugin need not be on the graph yet. One batch may carry the
    /// registration ahead of the `AddPlugin` that answers it, and until the id
    /// resolves the callback skips it.
    pub fn register_capture_consumer(&mut self, plugin_id: usize) -> Result<(), CommandError> {
        self.prepare_capture_consumer_registration(plugin_id)?
            .commit()
            .map(|_| ())
    }

    /// Reserve the single producer's next registration without publishing a
    /// graph command or acquiring input. The borrower binds its take before
    /// committing, so a render callback cannot outrun that preparation.
    pub fn prepare_capture_consumer_registration(
        &mut self,
        plugin_id: usize,
    ) -> Result<PreparedCaptureRegistration<'_>, CommandError> {
        if self.capture_consumers.contains(&plugin_id) {
            return Err(CommandError::CaptureConsumerRegistered { plugin_id });
        }
        if self.capture_consumers.len() >= CRUMBS_CAPTURE_RESERVE {
            return Err(CommandError::CaptureBusFull);
        }
        if self.command_tx.slots() == 0 {
            return Err(CommandError::QueueFull);
        }
        self.prepare_capture_period();
        let period = self.capture_period.clone();
        Ok(PreparedCaptureRegistration {
            engine: self,
            plugin_id,
            period,
        })
    }

    pub fn is_current_capture_period(&self, expected: &CapturePeriodObservation) -> bool {
        self.capture_period.same_period(expected)
    }

    /// Adopt one weakly owned take service before acquiring its capture holder.
    pub fn adopt_capture_completion_service(
        &self,
        service: Box<dyn CaptureCompletionService>,
    ) -> Result<(), AudioThreadError> {
        self.audio_thread.adopt_capture_completion_service(service)
    }

    /// Stop feeding a native plugin the captured input.
    ///
    /// The ledger slot comes back only if the command reaches the ring: a
    /// failed push leaves the callback still feeding that consumer, and a
    /// ledger that freed the slot anyway would admit a registration the
    /// callback then refuses where nobody can hear it.
    pub fn unregister_capture_consumer(&mut self, plugin_id: usize) -> Result<(), CommandError> {
        self.push(GraphCommand::UnregisterCaptureConsumer(plugin_id))
    }

    /// Take an id off the capture ledger, wherever it leaves the bus from.
    pub(super) fn prune_capture_consumer(&mut self, plugin_id: usize) {
        if let Some(slot) = self
            .capture_consumers
            .iter()
            .position(|held| *held == plugin_id)
        {
            self.capture_consumers.swap_remove(slot);
            self.close_unused_capture();
        }
    }
}

/// An exclusive producer borrow, not an acquired input holder. Dropping it
/// leaves the graph and capture ledger untouched.
pub struct PreparedCaptureRegistration<'engine> {
    engine: &'engine mut EngineHandle,
    plugin_id: usize,
    period: CapturePeriodObservation,
}

impl PreparedCaptureRegistration<'_> {
    pub fn period(&self) -> &CapturePeriodObservation {
        &self.period
    }

    pub fn commit(self) -> Result<CapturePeriodObservation, CommandError> {
        self.engine
            .push(GraphCommand::RegisterCaptureConsumer(self.plugin_id))?;
        Ok(self.period)
    }
}
