//! Parameter and MIDI staging, held writes, and idle flushes.

use super::*;

impl super::Vst3Wrapper {
    pub(in crate::vst3_wrapper) fn sample_replay(&self) -> Option<Vst3ReplayCuts> {
        self.replay_endpoint
            .as_ref()?
            .sample(self.instance.host.replay_report_boundary())
    }

    pub(in crate::vst3_wrapper) fn prepare_replay(&self) -> Option<(u64, Option<Vst3ReplayCuts>)> {
        let pending = self.replay_endpoint.as_ref()?.pending()?;
        Some((pending, self.sample_replay()))
    }

    pub(in crate::vst3_wrapper) fn stage_replay(&self) -> Option<(u64, Vst3ReplayRequest)> {
        let (pending, before) = self.prepare_replay()?;
        #[cfg(any(test, feature = "engine-owned-command-fixture"))]
        if let Some(endpoint) = &self.replay_endpoint {
            endpoint.run_fixture_probe();
        }
        self.claim_replay(pending, before)
    }

    pub(in crate::vst3_wrapper) fn claim_replay(
        &self,
        pending: u64,
        before: Option<Vst3ReplayCuts>,
    ) -> Option<(u64, Vst3ReplayRequest)> {
        let endpoint = self.replay_endpoint.as_ref()?;
        let request = endpoint.claim(pending)?;
        let after = self.sample_replay();
        if before != Some(request.cuts)
            || after != Some(request.cuts)
            || self.parameter_changes.contains_parameter(request.parameter)
            || self
                .failed_writes
                .waiting()
                .iter()
                .any(|write| write.param_id == request.parameter)
            || !self
                .parameter_changes
                .stage(request.parameter, 0, request.value)
        {
            endpoint.finish(pending, Vst3ReplayOutcome::Withheld);
            return None;
        }
        Some((pending, request))
    }

    pub(in crate::vst3_wrapper) fn finish_replay(&self, pending: u64, outcome: Vst3ReplayOutcome) {
        if let Some(endpoint) = &self.replay_endpoint {
            endpoint.finish(pending, outcome);
        }
    }

    /// Hand the plugin the parameter writes waiting for it, with no audio, while
    /// nothing else will. **Control path only.**
    ///
    /// A processor learns a host write only from a block's
    /// `inputParameterChanges`, and an instance no engine is running receives
    /// no block — so a plugin whose controller defers to its processor (one
    /// that refuses `setParamNormalized` and reads its values back from the
    /// processor) would hold the old value, report it, and save it, for as long
    /// as the instance stays out of the engine. VST3 defines the host's answer:
    /// a `process` call with no audio buses, which exists to flush parameters.
    ///
    /// Only while the instance is active and not in the processing state, which
    /// with the caller's exclusive access means no processing thread is inside
    /// or about to enter the plugin. The writes are read without being taken
    /// and cleared only once the plugin has processed them, so a plugin that
    /// refuses the flush keeps them queued for its first real block, and an
    /// editor edit made meanwhile is never replaced by the older value.
    pub(in crate::vst3_wrapper) fn flush_parameters_while_idle(&mut self) {
        if !self.activated || self.processing.is_processing() {
            return;
        }
        let Some(processor) = self.processor.clone() else {
            return;
        };

        self.parameter_changes.reset();
        let peeked = self
            .instance
            .host
            .state
            .peek_parameter_edits(self.gesture_scratch.as_mut_slice());
        if peeked == 0 {
            return;
        }
        // A peek holds no more parameters than the table has queues, so every
        // write it read is staged.
        for update in &self.gesture_scratch[..peeked] {
            self.parameter_changes
                .stage(update.param_id, 0, update.value);
        }

        // SAFETY: exclusive control access, the claim every control-path
        // lifecycle call is made under; the component is active and not
        // processing, so no processing thread is inside the plugin.
        if !entered_processing(unsafe { processor.setProcessing(1) }) {
            self.parameter_changes.reset();
            return;
        }

        self.output_parameter_changes.reset();
        self.output_events.begin(0);
        let mut data = flush_process_data(
            self.process_mode,
            borrowed_ptr::<_, IParameterChanges>(&self.parameter_changes),
            borrowed_ptr::<_, IParameterChanges>(&self.output_parameter_changes),
            borrowed_ptr::<_, IEventList>(&self.output_events),
        );
        // SAFETY: exclusive control access inside the processing state just
        // entered; `data` names no audio bus, and its parameter list is this
        // wrapper's own, live for the call.
        let flushed = unsafe { processor.process(&mut data) } == kResultOk;
        // SAFETY: as for the `setProcessing(1)` above.
        unsafe { processor.setProcessing(0) };

        if flushed {
            self.discard_failed_writes_reported_over();
            self.forward_processor_output();
            self.output_events.commit(&mut self.output_note_producer);
            self.instance
                .host
                .state
                .settle_parameter_edits(&self.gesture_scratch[..peeked]);
            // What the flush delivered is newer than a failed call's write.
            for update in &self.gesture_scratch[..peeked] {
                self.failed_writes.discard(update.param_id);
            }
        }
        self.parameter_changes.reset();
    }

    /// Carry what the processor reported in this call's
    /// `outputParameterChanges` to the controller and the host's observers.
    /// **RT-safe**: the audio thread runs it after every block.
    ///
    /// The value the host handed the processor for a parameter in this same
    /// call, reported back unchanged, is the processor repeating what it was
    /// told — automation played back, a knob the user is turning in the
    /// editor, a host write — and is dropped: forwarded, it would come back as
    /// a plugin-made edit and mark the project dirty on every automation point
    /// played. Any other value passes, including a correction of the one it was
    /// handed: unlike a CLAP event, the input list holds the value the host
    /// wrote, so an echo can be told from a clamp.
    ///
    /// A component with no controller declares no parameter, so its reports
    /// have no reader: none is forwarded and none counted as lost.
    pub(in crate::vst3_wrapper) fn forward_processor_output(&mut self) {
        if self.instance.controller().is_none() {
            self.output_parameter_changes.reset();
            return;
        }
        self.instance
            .host
            .state
            .add_dropped_controller_updates(self.output_parameter_changes.refused.get());
        for (param_id, reported) in self.output_parameter_changes.settled() {
            let Some(value) = self.own_report(param_id, reported) else {
                continue;
            };
            let observed = self.read_only_parameters.binary_search(&param_id).is_err();
            self.instance
                .host
                .record_processor_output(param_id, value, observed);
        }
        self.output_parameter_changes.reset();
    }

    /// The value a report of `reported` moves `param_id` to, or `None` when it
    /// is unusable or only repeats what this call handed the processor.
    pub(in crate::vst3_wrapper) fn own_report(
        &self,
        param_id: ParamID,
        reported: ParamValue,
    ) -> Option<ParamValue> {
        let value = accepted_processor_report(reported)?;
        // The host's own value in either form: a write past the range repeated
        // as it was, or a report past the range against a write at its edge.
        let repeated = self.parameter_changes.carries(param_id, reported)
            || self.parameter_changes.carries(param_id, value);
        (!repeated).then_some(value)
    }

    /// Let go of each failed call's write whose parameter a successful call
    /// reported a value for. **RT-safe.**
    pub(in crate::vst3_wrapper) fn discard_failed_writes_reported_over(&mut self) {
        for (param_id, reported) in self.output_parameter_changes.settled() {
            if accepted_processor_report(reported).is_some() {
                self.failed_writes.discard(param_id);
            }
        }
    }

    /// Settle the writes of a block the processor failed: a resend has had its
    /// second attempt and is counted as lost, and each other parameter's last
    /// value waits for a success. What the processor reported in that call
    /// decides nothing. **RT-safe.**
    pub(in crate::vst3_wrapper) fn keep_failed_writes(
        &mut self,
        parameter_updates: &[HostParameterUpdate],
        replay_parameter: Option<ParamID>,
    ) {
        let resent = &self.resent[..self.resent_count];
        let mut lost = resent.len() as u32;
        let mapped = &self.midi_parameter_scratch[..self.midi_parameter_count];
        for (param_id, value) in self.parameter_changes.settled() {
            if replay_parameter == Some(param_id) {
                continue;
            }
            // A newer value of the block's own beside a resend gets its own
            // attempts.
            let written_by_the_block = parameter_updates
                .iter()
                .any(|update| update.param_id == param_id)
                || mapped.iter().any(|&(mapped_id, ..)| mapped_id == param_id);
            if (written_by_the_block || !resent.contains(&param_id))
                && !self.failed_writes.hold(param_id, value, true)
            {
                lost += 1;
            }
        }
        self.instance.host.state.add_dropped_parameter_edits(lost);
    }
    /// Queue the engine's writes and the block's mapped controller values for a
    /// block the plugin is not handed, so they land on the first block that
    /// reaches the processor. They go in as host writes, which take precedence
    /// over a gesture for the same parameter exactly as they would have inside
    /// the block. They are late by then, so they land at the head of that
    /// block, each parameter on the last value its points reached.
    ///
    /// Each is newer than a failed call's waiting write, which is let go even
    /// when the queue has no room for the newer one.
    ///
    /// RT-safe: the queue coalesces into preallocated slots without a lock.
    pub(in crate::vst3_wrapper) fn hold_block_parameter_writes(
        &mut self,
        parameter_updates: &[HostParameterUpdate],
    ) {
        for update in parameter_updates {
            self.instance
                .host
                .state
                .queue_host_parameter_write(update.param_id, update.value);
            self.failed_writes.discard(update.param_id);
        }
        for index in 0..self.midi_parameter_count {
            let (param_id, offset, value) = self.midi_parameter_scratch[index];
            self.hold_mapped_value(parameter_updates, param_id, offset, value);
        }
    }

    /// Queue a mapped controller's value for a later block, unless a host write
    /// to the same parameter later in this block than the controller's message
    /// is the newer value and keeps the slot. **RT-safe.**
    pub(in crate::vst3_wrapper) fn hold_mapped_value(
        &mut self,
        parameter_updates: &[HostParameterUpdate],
        param_id: ParamID,
        offset: u32,
        value: f64,
    ) {
        let superseded = parameter_updates
            .iter()
            .any(|update| update.param_id == param_id && update.sample_offset > offset);
        if !superseded {
            self.instance
                .host
                .state
                .queue_host_parameter_write(param_id, value);
            self.failed_writes.discard(param_id);
        }
    }
    /// Stage every parameter write the coming block should carry: first the
    /// edits the plugin's own editor made and the failed calls' writes, at the
    /// block's head, then the host's, each at its own sample offset — so a
    /// value the app just wrote at the head wins over a stale gesture for the
    /// same parameter, and an automation ramp keeps every point.
    ///
    /// A failed call's write goes only once a call has succeeded, and only
    /// while nothing newer for its parameter waits or writes at the head.
    ///
    /// A write the table has no queue for is held for the next block, at its
    /// head.
    ///
    /// RT-safe: drains into preallocated scratch and writes into preallocated
    /// queues and slots.
    pub(in crate::vst3_wrapper) fn stage_parameter_updates(
        &mut self,
        parameter_updates: &[HostParameterUpdate],
    ) {
        self.parameter_changes.reset();

        // The gesture queue goes first, into an empty table no smaller than
        // it, so everything waiting there is handed to the plugin in this
        // block. A failed call's write takes a queue that is left, or waits.
        let drained = self
            .instance
            .host
            .state
            .drain_parameter_edits(self.gesture_scratch.as_mut_slice());
        for update in &self.gesture_scratch[..drained] {
            self.parameter_changes
                .stage(update.param_id, 0, update.value);
            self.failed_writes.discard(update.param_id);
        }

        let mapped = &self.midi_parameter_scratch[..self.midi_parameter_count];
        self.failed_writes.discard_superseded(parameter_updates);
        for &(param_id, offset, _) in mapped {
            if offset == 0 {
                self.failed_writes.discard(param_id);
            }
        }
        self.resent_count = 0;
        self.failed_writes.release(|write, _| {
            let staged = self.parameter_changes.stage(write.param_id, 0, write.value);
            if staged {
                self.resent[self.resent_count] = write.param_id;
                self.resent_count += 1;
            }
            staged
        });
        // What did not fit is older than the block's own write of it.
        self.failed_writes
            .discard_overridden_by_block(parameter_updates);
        for &(param_id, ..) in mapped {
            self.failed_writes.discard(param_id);
        }

        for update in parameter_updates {
            if !self
                .parameter_changes
                .stage(update.param_id, update.sample_offset, update.value)
            {
                self.instance
                    .host
                    .state
                    .queue_host_parameter_write(update.param_id, update.value);
            }
        }
        // After the host's own writes, each at its sample: a controller the
        // block carried moves its parameter from the value the host set, and
        // on a sample both wrote the controller's value is the one that stands.
        for index in 0..self.midi_parameter_count {
            let (param_id, offset, value) = self.midi_parameter_scratch[index];
            if !self.parameter_changes.stage(param_id, offset, value) {
                self.hold_mapped_value(parameter_updates, param_id, offset, value);
            }
        }
    }

    /// Stage a block's MIDI: keys into the event list, and every channel
    /// message the plugin maps onto a parameter into the scratch
    /// [`Self::stage_parameter_updates`] adds after the host's writes. A
    /// message the plugin maps to nothing is one it declined. **RT-safe.**
    pub(in crate::vst3_wrapper) fn stage_midi(&mut self, midi_events: &[HostMidiEvent]) {
        self.event_list.reset();
        self.midi_parameter_count = 0;
        if !self.accepts_midi {
            // A plugin with no event input bus must not be handed events. This
            // is the point at which VST3 declines to inherit the "every plugin
            // accepts MIDI" answer the engine's slot gives for CLAP.
            return;
        }
        for event in midi_events {
            if event.message == HostMidiMessage::Note {
                self.event_list.push(note_event(*event));
                continue;
            }
            let Some((param_id, value)) = self.midi_controller_assignments.parameter_change(event)
            else {
                continue;
            };
            let Some(slot) = self
                .midi_parameter_scratch
                .get_mut(self.midi_parameter_count)
            else {
                continue;
            };
            *slot = (param_id, event.frame_offset, value);
            self.midi_parameter_count += 1;
        }
    }
}
