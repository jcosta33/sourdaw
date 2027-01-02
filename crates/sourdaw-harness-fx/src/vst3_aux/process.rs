use super::*;

impl IAudioProcessorTrait for Vst3AuxInstrument {
    unsafe fn setBusArrangements(
        &self,
        _inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        if num_ins != 0 || num_outs != self.outputs.len() as int32 || outputs.is_null() {
            return kResultFalse;
        }
        // SAFETY: `outputs` covers `num_outs` elements per VST3 contract.
        let requested = unsafe { std::slice::from_raw_parts(outputs, self.outputs.len()) };
        if requested
            .iter()
            .zip(self.outputs.iter())
            .all(|(req, (_, expected, _))| req == expected)
        {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getBusArrangement(
        &self,
        direction: BusDirection,
        index: int32,
        arrangement: *mut SpeakerArrangement,
    ) -> tresult {
        if direction != BusDirections_::kOutput as BusDirection || arrangement.is_null() {
            return kInvalidArgument;
        }
        let Some((_, expected, _)) = usize::try_from(index)
            .ok()
            .and_then(|row| self.outputs.get(row))
        else {
            return kInvalidArgument;
        };
        // SAFETY: `arrangement` is a valid non-null out parameter.
        unsafe { *arrangement = *expected };
        kResultOk
    }

    unsafe fn canProcessSampleSize(&self, symbolic_sample_size: int32) -> tresult {
        if symbolic_sample_size == SymbolicSampleSizes_::kSample32 as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn getLatencySamples(&self) -> uint32 {
        0
    }

    unsafe fn setupProcessing(&self, setup: *mut ProcessSetup) -> tresult {
        if setup.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `setup` is non-null for the duration of this call.
        let setup = unsafe { &*setup };
        if setup.symbolicSampleSize == SymbolicSampleSizes_::kSample32 as int32 {
            kResultOk
        } else {
            kResultFalse
        }
    }

    unsafe fn setProcessing(&self, _state: TBool) -> tresult {
        kResultOk
    }

    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `data` is valid for this call.
        let data = unsafe { &*data };
        let mut gain_points = GainPoints::new();
        // SAFETY: `inputParameterChanges` is null or live for this call.
        if let Some(changes) = unsafe { ComRef::from_raw(data.inputParameterChanges) } {
            // SAFETY: `changes` is live for this call.
            let count = unsafe { changes.getParameterCount() };
            for index in 0..count {
                // SAFETY: `index` is below `count`.
                let raw_queue = unsafe { changes.getParameterData(index) };
                // SAFETY: `raw_queue` is null or a queue owned by `changes`.
                let Some(queue) = (unsafe { ComRef::from_raw(raw_queue) }) else {
                    continue;
                };
                // SAFETY: `queue` is live for this call.
                if unsafe { queue.getParameterId() } != GAIN_PARAM_ID {
                    continue;
                }
                // SAFETY: `queue` is live for this call.
                let points = unsafe { queue.getPointCount() };
                for point in 0..points {
                    let (mut offset, mut value) = (0, 0.0);
                    // SAFETY: `point` is below `points` and locals are writable.
                    if unsafe { queue.getPoint(point, &mut offset, &mut value) } == kResultOk {
                        gain_points.push(offset.max(0) as u32, value);
                    }
                }
            }
        }

        if data.numOutputs < self.outputs.len() as int32 || data.outputs.is_null() {
            gain_points.apply_all(&self.echo);
            return kResultOk;
        }

        // SAFETY: `outputs` covers `self.outputs.len()` elements.
        let outputs = unsafe { std::slice::from_raw_parts(data.outputs, self.outputs.len()) };
        let active_mask = self.active_output_buses.load(Ordering::Relaxed);
        // SAFETY: `inputEvents` is null or live for this call.
        let events = unsafe { ComRef::from_raw(data.inputEvents) };
        // SAFETY: `events` is live for this call.
        let event_count = events.map_or(0, |events| unsafe { events.getEventCount() });
        let mut next_event = 0;
        // SAFETY: `Event` is plain C data.
        let mut event: Event = unsafe { std::mem::zeroed() };
        let mut pending = false;

        for frame in 0..data.numSamples.max(0) {
            gain_points.apply_due(&self.echo, frame as u32);
            while next_event < event_count || pending {
                if !pending {
                    let Some(events) = events else { break };
                    // SAFETY: `next_event < event_count` and `event` is local.
                    if unsafe { events.getEvent(next_event, &mut event) } != kResultOk {
                        next_event += 1;
                        continue;
                    }
                    next_event += 1;
                    pending = true;
                }
                if event.sampleOffset > frame {
                    break;
                }
                pending = false;
                if event.r#type == EventTypes_::kNoteOnEvent as u16 {
                    // SAFETY: type tag says `noteOn` is active.
                    let note = unsafe { event.__field0.noteOn };
                    self.voice.note_on(note.pitch, note.velocity);
                    self.aux_phase.set(0);
                } else if event.r#type == EventTypes_::kNoteOffEvent as u16 {
                    // SAFETY: type tag says `noteOff` is active.
                    let note = unsafe { event.__field0.noteOff };
                    self.voice.note_off(note.pitch);
                }
            }

            let mut level = self.voice.level(self.echo.gain() as f32);
            let phase = self.aux_phase.get();
            self.aux_phase.set(if phase == 112 { 0 } else { phase + 1 });
            if phase >= 56 {
                level = -level;
            }

            for (row, (bus, (_, _, factors))) in outputs.iter().zip(self.outputs.iter()).enumerate()
            {
                if row != 0 && (active_mask & (1usize << row)) == 0 {
                    continue;
                }
                // SAFETY: reading 32-bit sample arm for an active bus.
                let table = unsafe { bus.__field0.channelBuffers32 };
                if table.is_null() || (bus.numChannels as usize) < factors.len() {
                    continue;
                }
                for (channel, factor) in factors.iter().enumerate() {
                    // SAFETY: `channel < factors.len() <= bus.numChannels`.
                    let slot = unsafe { table.add(channel) };
                    // SAFETY: `slot` points to an initialized channel pointer entry.
                    let channel_ptr = unsafe { *slot };
                    if channel_ptr.is_null() {
                        continue;
                    }
                    // SAFETY: `frame < data.numSamples` in host scratch.
                    let sample = unsafe { channel_ptr.add(frame as usize) };
                    // SAFETY: `sample` points to a writable `f32` in the output buffer.
                    unsafe { *sample = level * factor };
                }
            }
        }
        gain_points.apply_all(&self.echo);
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        0
    }
}
