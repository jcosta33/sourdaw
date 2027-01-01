//! Hosted plugin parameter writes, state-restore synchronization, polling and display text.

use super::super::control::{
    without_stalling_async_worker, ParameterWriteError, PluginControlError, PluginControlRefusal,
    PluginStateError,
};
use super::super::pending_parameters::{PendingParameterUpdate, PENDING_PARAMETER_CAPACITY};
use super::{PolledParameters, SharedHostedPlugin, CONTROL_GATE_POLL};
use daw_plugin_host::{HostParameterOrigin, HostedPluginRuntime, PluginError, PluginParameter};
use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};

impl<Runtime: HostedPluginRuntime> SharedHostedPlugin<Runtime> {
    /// Queue one parameter write for this plugin's next process call, from the
    /// audio thread.
    ///
    /// The audio-thread counterpart of [`Self::enqueue_parameter`], and
    /// deliberately not that method: the control entry takes
    /// `lock_non_rt_control`, checks the instance's lifecycle, and copies the
    /// write into the editor's queue, none of which the audio thread may do.
    /// It skips each of them for a reason rather than for speed. The lifecycle
    /// and activation checks are already enforced where they bind — an
    /// unloading or inactive instance is never handed a block, because
    /// [`Self::with_process`] refuses it. Nothing clears the queue an unload
    /// leaves behind, and nothing needs to: the writes it holds are never
    /// delivered once the lifecycle closes, and the retirement sweep drops the
    /// instance whole, queue included. The editor is not told,
    /// because an automated parameter is not a host-side edit: the plugin moves
    /// its own parameter and reports it back through its own parameter events,
    /// which is how every format expects a processor-side change to reach the
    /// editor.
    ///
    /// The queue admits this second producer. Its slots run a
    /// `EMPTY → WRITING → READY` compare-and-swap state machine that already
    /// serialises the control-thread producer against the audio thread's drain,
    /// and it serialises two producers by exactly the same transitions: a slot
    /// is owned by whoever won the CAS into `WRITING`. Coalescing keeps at most
    /// one pending value per parameter id and sample: where a write meets a
    /// pending one for the same id at the same `sample_offset`, the later
    /// sequence number survives, so a control write and an audio write of the
    /// same parameter at the head of one process call collapse to the later of
    /// the two rather than to both. Writes at different samples are distinct
    /// points of one ramp and each reaches the plugin, in sample order.
    ///
    /// `sample_offset` is the sample of the next process call the write
    /// applies at, in the frame of reference the engine hands that call (see
    /// `NativePlugin::apply_parameter_on_audio_thread`). A block the plugin is
    /// not handed leaves its writes queued and moves them to the head of the
    /// block that delivers them.
    ///
    /// That ordering is what coalescing guarantees, and only that. A producer
    /// takes its sequence number before it reaches a slot, so one descheduled
    /// for longer than a block between taking a sequence and publishing it
    /// finds no pending value left to fold into and publishes an older write
    /// after newer ones have already drained — a window the queue does not
    /// close, and one the control path's own lock keeps to a single writer.
    ///
    /// A non-finite value is refused without touching the queue, mirroring the
    /// control path: `NaN` reaching the plugin is a parameter the host can
    /// never move back.
    pub fn enqueue_parameter_on_audio_thread(
        &self,
        param_id: u32,
        value: f64,
        sample_offset: u32,
    ) -> bool {
        if !value.is_finite() {
            return false;
        }

        self.pending_parameters
            .enqueue_with_origin(
                param_id,
                value,
                sample_offset,
                HostParameterOrigin::Scheduled,
            )
            .is_ok()
    }

    pub fn enqueue_parameter(&self, param_id: u32, value: f64) -> Result<(), ParameterWriteError> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;

        if !self.activated {
            return Err(ParameterWriteError::NotActivated {
                plugin: self.name.clone(),
            });
        }

        if !value.is_finite() {
            return Err(ParameterWriteError::NonFinite {
                plugin: self.name.clone(),
                value,
            });
        }

        // A control write has no timeline position: it lands at the head of
        // the next block.
        self.pending_parameters
            .enqueue(param_id, value, 0)
            .map_err(|()| ParameterWriteError::QueueFull {
                plugin: self.name.clone(),
            })?;
        self.parameter_write_epoch.fetch_add(1, Ordering::AcqRel);

        // The processor learns about this write from the audio thread. The
        // editor is a different object in some formats and has to be told
        // separately, or its knob keeps showing the value the user moved away
        // from. Queued first so a write that arrives while the audio thread
        // holds the seam is delivered by the next control visit rather than
        // lost.
        let _ = self.editor_parameter_writes.enqueue(param_id, value, 0);
        if let Some(_guard) = self.try_claim_control() {
            // SAFETY: the guard holds the control side of the access seam, so
            // the audio thread cannot be inside the wrapper.
            self.show_editor_the_host_writes(unsafe { &mut *self.wrapper.get() });
        }
        Ok(())
    }

    /// Hand the plugin's editor every host-side write it has not seen.
    ///
    /// Control path only. The caller must already hold the control side of the
    /// access seam, which is what makes this safe to call with a live `&mut`
    /// borrow of the wrapper.
    fn show_editor_the_host_writes(&self, plugin: &mut Runtime) {
        let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
        let count = self.editor_parameter_writes.drain(&mut drained);
        for update in &drained[..count] {
            plugin.apply_host_parameter_write_to_editor(update.param_id, update.value);
        }
    }

    pub fn get_state_after_pending_parameters_drain(
        &self,
        timeout: Duration,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.read_state_after_parameters_drain(timeout)
    }

    /// [`Self::get_state_after_pending_parameters_drain`], except that the wait
    /// for the control gate ends, refusing `GateBusy`, once `abandoned` says
    /// the caller no longer wants the state. The deadline and the verdict a
    /// deadline brings are the waiting lock's own.
    pub fn get_state_after_pending_parameters_drain_unless(
        &self,
        timeout: Duration,
        abandoned: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        let _non_rt_control_guard = self.lock_non_rt_control_unless(abandoned)?;
        self.read_state_after_parameters_drain(timeout)
    }

    fn read_state_after_parameters_drain(
        &self,
        timeout: Duration,
    ) -> Result<Vec<u8>, PluginControlError<PluginStateError>> {
        self.ensure_active_lifecycle()?;

        self.with_control_locked(timeout, |plugin| {
            if self.pending_parameters.has_pending() {
                return Err(PluginStateError::PendingWrites {
                    plugin: self.name.clone(),
                });
            }

            plugin.get_state().map_err(PluginStateError::Plugin)
        })
    }

    pub(crate) fn begin_state_restore(&self) -> u64 {
        self.restore_ticket
            .fetch_add(1, Ordering::AcqRel)
            .wrapping_add(1)
    }

    pub(crate) fn state_restore_is_current(&self, ticket: u64) -> bool {
        self.restore_ticket.load(Ordering::Acquire) == ticket
            && self.ensure_active_lifecycle().is_ok()
    }

    /// Restore a plugin state chunk and invalidate any queued host parameter
    /// writes that predate it, for both the processor and the editor.
    ///
    /// A failed `plugin.set_state` leaves both queues intact because the plugin
    /// continues running on its previous state.
    pub(crate) fn set_state_invalidating_pending_parameters(
        &self,
        timeout: Duration,
        plugin_state: &[u8],
        admit: impl FnOnce() -> bool,
    ) -> Result<Option<Vec<PluginParameter>>, PluginControlError<PluginError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;

        self.with_control_locked(timeout, |plugin| {
            if !admit() {
                return Ok(None);
            }
            plugin.set_state(plugin_state)?;
            self.pending_parameters.clear();
            self.editor_parameter_writes.clear();
            self.parameter_write_epoch.fetch_add(1, Ordering::AcqRel);
            Ok(Some(plugin.get_parameters()))
        })
    }

    /// Read the plugin's *current* parameter values, or `None` when the host's
    /// own cache is the newer of the two.
    ///
    /// A user turning a knob in the plugin's own editor changes values the host
    /// never wrote, and CLAP gives no host-side notification this binding layer
    /// surfaces — `clap_host_params.rescan` is a no-op stub here and GUI edits
    /// reach a host through the process output event list, which this runtime
    /// does not read. So the values are polled from the plugin on the control
    /// path instead, through the same CAS seam every other control operation
    /// uses, and never from the audio thread.
    ///
    /// `None` when parameter writes are still queued for the audio thread: those
    /// were accepted from the host side and have not reached the plugin yet, so
    /// the plugin would answer with the value they are about to replace and a
    /// poll would report a knob snapping back. The cache already holds them, and
    /// it is authoritative until the queue drains.
    ///
    /// Known limitation, deliberately accepted here: the queue only drains on
    /// the process path, and the scheduler short-circuits a **bypassed** effect
    /// before `with_process` ever runs. A bypassed instance whose queue is
    /// non-empty therefore refuses every poll, and its host-side cache stays
    /// authoritative until it is un-bypassed. Nothing is lost — the cache holds
    /// every value this host wrote — but a change made inside the plugin's own
    /// editor while bypassed is not visible until then.
    pub fn poll_parameters(
        &self,
        timeout: Duration,
    ) -> Result<Option<Vec<PluginParameter>>, PluginControlRefusal> {
        self.poll_parameters_with_epoch(timeout)
            .map(|polled| polled.map(|snapshot| snapshot.parameters))
    }

    /// Read the plugin's current parameter values alongside the host write
    /// epoch captured under the control gate, or `None` while writes remain
    /// queued for the audio thread.
    pub(crate) fn poll_parameters_with_epoch(
        &self,
        timeout: Duration,
    ) -> Result<Option<PolledParameters>, PluginControlRefusal> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        let write_epoch = self.parameter_write_epoch.load(Ordering::Acquire);

        self.with_control_locked(timeout, |plugin| -> Result<_, std::convert::Infallible> {
            // The regular control-path visit, and so the place a write that
            // could not be delivered when it was made finally reaches the
            // editor.
            self.show_editor_the_host_writes(plugin);

            if self.pending_parameters.has_pending() {
                return Ok(None);
            }

            Ok(Some(PolledParameters {
                parameters: plugin.get_parameters(),
                write_epoch,
            }))
        })
        .map_err(PluginControlError::into_refusal)
    }

    /// Fill in the plugin's own text for each parameter's current value, one
    /// short gate visit per parameter.
    ///
    /// Text is a plugin callback of unbounded latency, so it is read outside
    /// the enumeration that produced `parameters`, and the pass is the lowest
    /// priority reader of the gate. It starts no read while it sees a caller
    /// registered as waiting for it: the gate is a polled try-lock, so a holder
    /// that released and retook it at once would never be seen free by that
    /// waiter. A caller registering between that check and the try-lock can be
    /// overtaken by one read. A busy gate is waited for, but only until the one deadline of
    /// `budget` from the call, computed once and monotonic.
    ///
    /// The pass runs on a snapshot, never on a cache: a caller that cached the
    /// snapshot's values first merges the text back with
    /// [`merge_parameter_text`], which keeps it only where the value is unchanged.
    ///
    /// A parameter the deadline cuts off keeps `display_text` as it was (`None`
    /// after an enumeration), which readers show as the plain number. Any other
    /// refusal ends the pass, since the instance will not answer.
    pub fn fill_parameter_text(&self, parameters: &mut [PluginParameter], budget: Duration) {
        let deadline = Instant::now() + budget;
        for parameter in parameters.iter_mut() {
            let Some(text) = self.read_text_before(deadline, parameter.id, parameter.value) else {
                return;
            };
            parameter.display_text = text;
        }
    }

    /// Read each value on the UI thread, releasing the control gate between reads.
    pub fn fill_parameter_text_on_ui_thread(
        &self,
        parameters: &mut [PluginParameter],
        budget: Duration,
        ui: &dyn crate::host::ui_thread::UiThread,
    ) where
        Runtime: 'static,
    {
        let deadline = Instant::now() + budget;
        for parameter in parameters.iter_mut() {
            loop {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return;
                };
                if self.control_gate_waiters.load(Ordering::Acquire) > 0 {
                    Self::pause_between_gate_polls();
                    continue;
                }
                let id = parameter.id;
                let value = parameter.value;
                let read = self
                    .try_control_visit()
                    .map_err(PluginControlError::Refused)
                    .and_then(|visit| {
                        visit.on_ui_thread_within(ui, remaining, remaining, move |plugin| {
                            plugin.parameter_value_text(id, value)
                        })
                    });
                match read {
                    Ok(text) => {
                        parameter.display_text = text;
                        break;
                    }
                    Err(PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })) => {
                        Self::pause_between_gate_polls();
                    }
                    Err(_) => return,
                }
            }
        }
    }

    /// One parameter's text, read once no caller is queued for the gate and the
    /// gate is free. `None` ends the pass: the deadline passed, or the instance
    /// refused for a reason waiting will not cure.
    fn read_text_before(&self, deadline: Instant, id: u32, value: f64) -> Option<Option<String>> {
        loop {
            let remaining = deadline.checked_duration_since(Instant::now())?;
            if self.control_gate_waiters.load(Ordering::Acquire) > 0 {
                Self::pause_between_gate_polls();
                continue;
            }
            let read = self.try_with_control(remaining, |plugin| {
                Ok::<_, std::convert::Infallible>(plugin.parameter_value_text(id, value))
            });
            match read {
                Ok(text) => return Some(text),
                Err(PluginControlError::Refused(PluginControlRefusal::GateBusy { .. })) => {
                    #[cfg(test)]
                    self.text_pass_busy_gate_pauses
                        .fetch_add(1, Ordering::AcqRel);
                    Self::pause_between_gate_polls();
                }
                Err(_) => return None,
            }
        }
    }

    /// One poll interval of a text pass's wait, handed off the async worker
    /// because the pass is reached from async command bodies. Not wrapped around
    /// the whole loop: `try_with_control` hands off by itself and must not nest.
    fn pause_between_gate_polls() {
        without_stalling_async_worker(|| thread::sleep(CONTROL_GATE_POLL));
    }

    /// Whether any host-side parameter write is still queued for the audio
    /// thread.
    ///
    /// Narrow accessor for the command layer's parameter-cache write-back: a
    /// snapshot polled before such a write was accepted is older than the cache,
    /// and storing it would revert the write.
    pub fn has_pending_parameter_writes(&self) -> bool {
        self.pending_parameters.has_pending()
    }

    pub(crate) fn parameter_write_epoch(&self) -> u64 {
        self.parameter_write_epoch.load(Ordering::Acquire)
    }

    /// Control-only pending IDs. The caller must hold this owner's control
    /// gate and the landed wrapper access seam, excluding clear, other control
    /// enqueues and audio drains while the queue is observed.
    pub(crate) fn pending_parameter_ids(&self) -> HashSet<u32> {
        self.pending_parameters.published_parameter_ids().collect()
    }
}
