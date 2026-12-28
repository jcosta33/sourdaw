//! Block processing dispatch, pass-through, and silence.

use super::*;

impl super::Vst3Wrapper {
    /// Answer a block the plugin must not be handed, the way ADR 0021 DG-003
    /// decides for a failed slot: only an effect with a valid dry input passes
    /// it, because muting a crashed EQ takes the track with it.
    ///
    /// Two shapes have no valid dry input to pass. An instrument, which the
    /// factory's sub-categories name — a synth fed routed audio would otherwise
    /// emit that signal at unity out of a voice slot. And any plugin declaring
    /// no main input bus, a generator such as a test-tone, whose own bus
    /// declaration says it consumes no audio and so has none to hand back.
    ///
    /// The CLAP backend splits on the same two, for the same reasons.
    pub(in crate::vst3_wrapper) fn pass_failed_block(
        &self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
    ) {
        if self.fails_silent() {
            Self::silence_outputs(outputs, num_samples);
        } else {
            Self::pass_through(inputs, outputs, num_samples);
        }
    }

    /// Whether a failed slot is silenced rather than passed dry: see
    /// [`Self::pass_failed_block`].
    pub(in crate::vst3_wrapper) fn fails_silent(&self) -> bool {
        self.is_instrument || self.input_programme.is_none()
    }
    /// Write silence over the engine's bus, for a block whose output the plugin
    /// did not produce.
    pub(in crate::vst3_wrapper) fn silence_outputs(outputs: &mut [&mut [f32]], num_samples: usize) {
        for out in outputs.iter_mut() {
            let len = num_samples.min(out.len());
            out[..len].fill(0.0);
        }
    }

    /// Copy the block straight through, for every case where the plugin must not
    /// be handed it.
    pub(in crate::vst3_wrapper) fn pass_through(
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
    ) {
        for (channel, out) in outputs.iter_mut().enumerate() {
            if channel >= inputs.len() {
                continue;
            }
            let len = num_samples.min(inputs[channel].len()).min(out.len());
            out[..len].copy_from_slice(&inputs[channel][..len]);
        }
    }
    /// Hand one block to the plugin. **Audio thread only.**
    ///
    /// RT-safe: no allocation, no lock, no I/O. Everything it hands the plugin
    /// was allocated in `from_factory` and is refilled in place.
    ///
    /// The waiting parameter writes are taken only once the block is known to
    /// reach the plugin: a block it is not handed leaves the editor's gestures
    /// queued and queues the engine's writes behind them, so nothing is lost
    /// and nothing older is put back over a newer edit.
    ///
    /// A block the plugin is handed and fails keeps each parameter's last value
    /// in `failed_writes`: it leads the block after the next successful call,
    /// once. Nothing the processor produced in the failed call is used, its
    /// notes are not redelivered, and the failure is latched.
    pub(in crate::vst3_wrapper) fn process_block(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        if self.layout_refusal.is_some() || !self.activated {
            self.hold_block_parameter_writes(parameter_updates);
            if self.layout_refusal.is_some() {
                self.pass_failed_block(inputs, outputs, num_samples);
            } else {
                Self::pass_through(inputs, outputs, num_samples);
            }
            return;
        }

        // The audio thread is the only thread VST3 allows to enter or leave the
        // processing state, so this is where the control thread's intent lands.
        self.sync_processing_state();

        if !self.processing.is_processing() {
            if !self.processing.wants_processing() {
                if self.start_refusal_signalled {
                    // The host stopped what the plugin refused to start: the
                    // control path retracts the out-of-service line.
                    self.start_refusal_signalled = false;
                    signal_pending_service_change();
                }
            } else if !self.start_refusal_signalled {
                self.start_refusal_signalled = true;
                self.processing_start_refused = true;
                signal_pending_service_change();
            }
            self.hold_block_parameter_writes(parameter_updates);
            Self::pass_through(inputs, outputs, num_samples);
            return;
        }

        // An active instance always holds its processor: activation needs it.
        self.stage_parameter_updates(parameter_updates);

        // Borrowed, not cloned: cloning would put an `AddRef`/`Release` pair —
        // vendor code, and an atomic each — on every block. Bound once here so
        // the check and the `process` call below share one borrow, leaving no
        // second lookup that could panic on the audio thread.
        let Some(processor) = self.processor.as_ref() else {
            Self::pass_through(inputs, outputs, num_samples);
            return;
        };
        let replay = if num_samples == 0 {
            None
        } else {
            self.stage_replay()
        };

        let samples = num_samples.min(MAX_BUFFER);
        let fed_channels = self.input_programme.map_or(0, |binding| binding.channels);
        let taken_channels = self.output_programme.map_or(0, |binding| binding.channels);

        fill_input_scratch(&mut self.input_scratch, inputs, fed_channels, samples);
        self.output_scratch[0][..samples].fill(0.0);
        self.output_scratch[1][..samples].fill(0.0);

        // Every pointer below addresses this wrapper's own preallocated storage
        // and is valid for the duration of the `process` call, which is the only
        // span VST3 lets a plugin read them for. The bus arrays were sized at
        // activation from the layout the plugin agreed to, so nothing here
        // allocates and nothing indexes past what the plugin declared.
        let mut in_ptrs: [*mut f32; CHANNELS] = [
            self.input_scratch[0].as_mut_ptr(),
            self.input_scratch[1].as_mut_ptr(),
        ];
        let mut out_ptrs: [*mut f32; CHANNELS] = [
            self.output_scratch[0].as_mut_ptr(),
            self.output_scratch[1].as_mut_ptr(),
        ];

        // SAFETY: `in_ptrs` holds `HOST_CHANNELS` pointers into this wrapper's
        // boxed input scratch, and both the array and the scratch outlive the
        // `process` call below in this same scope.
        unsafe {
            point_buses_at_scratch(
                &mut self.input_bus_buffers,
                self.input_programme,
                in_ptrs.as_mut_ptr(),
            )
        };
        let mut detector_ptr = self.detector_scratch.as_mut_ptr();
        if let Some((row, identity)) = self.detector {
            let buffer = &mut self.input_bus_buffers.descriptors[row];
            let destination = &mut self.detector_scratch[..samples];
            match detector {
                Some((HostedDetectorBinding::Vst3(token), source))
                    if token == identity.token()
                        && !self.instance.host.state.component_restart_pending()
                        && source.len() >= samples =>
                {
                    destination.copy_from_slice(&source[..samples]);
                    buffer.silenceFlags = 0;
                }
                _ => destination.fill(0.0),
            }
            buffer.__field0.channelBuffers32 = &mut detector_ptr;
        }
        // SAFETY: as above, for `out_ptrs` and the boxed output scratch.
        unsafe {
            point_buses_at_scratch(
                &mut self.output_bus_buffers,
                self.output_programme,
                out_ptrs.as_mut_ptr(),
            )
        };

        self.output_parameter_changes.reset();
        if let Some((_, request)) = replay {
            self.output_parameter_changes
                .arm_replay_output(request.parameter, request.value);
        }
        self.output_events.begin(samples);
        let refused = {
            let mut data = ProcessData {
                processMode: self.process_mode,
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                numSamples: samples as int32,
                numInputs: self.input_bus_buffers.descriptors.len() as int32,
                numOutputs: self.output_bus_buffers.descriptors.len() as int32,
                inputs: first_bus_pointer(&mut self.input_bus_buffers.descriptors),
                outputs: first_bus_pointer(&mut self.output_bus_buffers.descriptors),
                inputParameterChanges: if self.parameter_changes.is_empty() {
                    ptr::null_mut()
                } else {
                    borrowed_ptr::<_, IParameterChanges>(&self.parameter_changes)
                },
                outputParameterChanges: borrowed_ptr::<_, IParameterChanges>(
                    &self.output_parameter_changes,
                ),
                inputEvents: if self.event_list.is_empty() {
                    ptr::null_mut()
                } else {
                    borrowed_ptr::<_, IEventList>(&self.event_list)
                },
                outputEvents: borrowed_ptr::<_, IEventList>(&self.output_events),
                // A null context tells the plugin the host has no timeline, so
                // it is only replaced once that stops being true.
                processContext: if self.has_transport {
                    self.process_context.as_mut() as *mut ProcessContext
                } else {
                    ptr::null_mut()
                },
            };

            // SAFETY: the thread that runs this instance's blocks (the audio thread,
            // or the render thread of an offline instance), inside the processing
            // state the gate just confirmed; `processor` is retained by `self.processor`, and every
            // pointer in `data` addresses storage that outlives this call.
            unsafe { processor.process(&mut data) != kResultOk }
        };

        self.failed_writes.finish_call(!refused);
        if refused {
            // A refused block's output reaches nobody: its audio, notes and
            // reports are all dropped.
            if let Some((pending, _)) = replay {
                self.finish_replay(pending, Vst3ReplayOutcome::Indeterminate);
            }
            self.keep_failed_writes(
                parameter_updates,
                replay.map(|(_, request)| request.parameter),
            );
            self.pass_failed_block(inputs, outputs, num_samples);
            self.latch_process_refusal();
            return;
        }

        let compatible_replay = replay.is_some_and(|(_, request)| {
            self.sample_replay() == Some(request.cuts)
                && self.output_parameter_changes.replay_output_compatible(
                    request.parameter,
                    request.value,
                    &self.read_only_parameters,
                )
        });
        self.output_events.commit(&mut self.output_note_producer);
        self.discard_failed_writes_reported_over();
        self.forward_processor_output();
        if let Some((pending, request)) = replay {
            let after = self.sample_replay();
            let accepted = compatible_replay
                && after.is_some_and(|after| {
                    let mut expected = request.cuts;
                    if after.report_issued < expected.report_issued {
                        return false;
                    }
                    expected.report_issued = after.report_issued;
                    after == expected
                });
            let outcome = if accepted {
                Vst3ReplayOutcome::Accepted
            } else {
                Vst3ReplayOutcome::Indeterminate
            };
            self.finish_replay(pending, outcome);
        }

        if taken_channels == 0 {
            // No audio output bus at all — an analyzer taps the signal and
            // produces none of its own, so the block continues past it.
            Self::pass_through(inputs, outputs, num_samples);
            return;
        }

        // A main output bus narrower than the host's pair is fanned across it,
        // which is what a mono plugin in a stereo slot sounds like everywhere
        // else. Scratch above the accepted width was never written by the
        // plugin, so it must not reach the output.
        for (channel, out) in outputs.iter_mut().enumerate() {
            let source = channel.min(taken_channels - 1);
            let len = samples.min(out.len());
            out[..len].copy_from_slice(&self.output_scratch[source][..len]);
        }
    }
}
