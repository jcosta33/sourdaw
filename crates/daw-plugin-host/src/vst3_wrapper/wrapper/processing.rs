//! Block processing dispatch, pass-through, and silence.

use super::*;

impl super::Vst3Wrapper {
    /// Answer a block the plugin must not be handed, under the failed-slot
    /// policy: only an effect with a valid dry input passes it, because muting a
    /// crashed EQ takes the track with it.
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
        mut auxiliary: Vst3AuxOutputs<'_>,
    ) {
        let invalid_aux_state = !self.activated
            || self.layout_refusal.is_some()
            || self.instance.host.state.component_restart_pending();
        if invalid_aux_state {
            for dest in auxiliary.iter_mut().flatten() {
                *dest.activation_invalidated = true;
            }
        }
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
            for dest in auxiliary.iter_mut().flatten() {
                *dest.activation_invalidated = true;
            }
            Self::pass_through(inputs, outputs, num_samples);
            return;
        };

        let mut matched_slots: [Option<usize>; MAX_VST3_AUX_OUTPUTS] = [None; MAX_VST3_AUX_OUTPUTS];
        if !invalid_aux_state {
            for (dest_index, maybe_dest) in auxiliary.iter_mut().enumerate() {
                let Some(dest) = maybe_dest.as_mut() else {
                    continue;
                };
                let matched = self.aux_outputs.active.iter().position(|slot| {
                    slot.is_some_and(|active| {
                        active.identity.token() == dest.binding.token
                            && active.channels == dest.binding.channels
                    })
                });
                if let Some(slot_index) = matched {
                    matched_slots[dest_index] = Some(slot_index);
                } else {
                    *dest.activation_invalidated = true;
                }
            }
        }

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
        let mut aux_out_ptrs: [[*mut f32; CHANNELS]; MAX_VST3_AUX_OUTPUTS] =
            [[ptr::null_mut(); CHANNELS]; MAX_VST3_AUX_OUTPUTS];
        for (slot_index, active) in self.aux_outputs.active.iter().enumerate() {
            let Some(active) = active else {
                continue;
            };
            for (ptr, scratch) in aux_out_ptrs[slot_index]
                .iter_mut()
                .zip(&mut self.aux_outputs.scratch[slot_index])
                .take(active.channels)
            {
                scratch[..samples].fill(0.0);
                *ptr = scratch.as_mut_ptr();
            }
            let buffer = &mut self.output_bus_buffers.descriptors[active.row];
            buffer.numChannels = active.channels as int32;
            buffer.silenceFlags = 0;
            buffer.__field0.channelBuffers32 = aux_out_ptrs[slot_index].as_mut_ptr();
        }

        self.output_parameter_changes.reset();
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
            self.keep_failed_writes(parameter_updates);
            self.pass_failed_block(inputs, outputs, num_samples);
            self.latch_process_refusal();
            return;
        }

        self.output_events.commit(&mut self.output_note_producer);
        self.discard_failed_writes_reported_over();
        self.forward_processor_output();

        for (dest_index, maybe_dest) in auxiliary.into_iter().enumerate() {
            let (Some(slot_index), Some(dest)) = (matched_slots[dest_index], maybe_dest) else {
                continue;
            };
            if !dest.mix_enabled {
                continue;
            }
            let right_ch = usize::from(dest.binding.channels == 2);
            for (dst, src) in dest
                .left
                .iter_mut()
                .zip(&self.aux_outputs.scratch[slot_index][0][..samples])
            {
                *dst += *src;
            }
            for (dst, src) in dest
                .right
                .iter_mut()
                .zip(&self.aux_outputs.scratch[slot_index][right_ch][..samples])
            {
                *dst += *src;
            }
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
