//! VST3 audio processor interface and detector bus validation for the probe classes.

use std::ptr;
use std::sync::atomic::Ordering;
use vst3::ComRef;
use vst3::Steinberg::Vst::{
    AudioBusBuffers, BusDirection, BusDirections_, IAudioProcessorTrait, ProcessData, ProcessSetup,
    SpeakerArrangement, SymbolicSampleSizes_,
};
use vst3::Steinberg::{int32, kInvalidArgument, kResultFalse, kResultOk, tresult, uint32, TBool};

use super::{
    is_direction, DetectorProbe, Probe, DETECTOR_PROGRAMME_ROW, KEY_A_ROW, LOG_BUS_ARRANGEMENTS,
    LOG_DETECTOR_ARRANGEMENT_READ, LOG_SETUP_PROCESSING,
};

impl IAudioProcessorTrait for Probe {
    /// Accepts exactly the widths the class declares, as a plugin with fixed
    /// buses does.
    unsafe fn setBusArrangements(
        &self,
        inputs: *mut SpeakerArrangement,
        num_ins: int32,
        outputs: *mut SpeakerArrangement,
        num_outs: int32,
    ) -> tresult {
        self.record(LOG_BUS_ARRANGEMENTS);
        let input_direction = BusDirections_::kInput as BusDirection;
        let output_direction = BusDirections_::kOutput as BusDirection;
        if num_ins != self.audio_bus_count(input_direction)
            || num_outs != self.audio_bus_count(output_direction)
            || inputs.is_null()
            || outputs.is_null()
            || self.detector_on_wrong_thread()
        {
            return kResultFalse;
        }
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        // SAFETY: the non-null pointers cover the counts validated above.
        let inputs = unsafe { std::slice::from_raw_parts(inputs, num_ins as usize) };
        // SAFETY: likewise for outputs.
        let outputs = unsafe { std::slice::from_raw_parts(outputs, num_outs as usize) };
        for (direction, buses) in [(input_direction, inputs), (output_direction, outputs)] {
            if buses.iter().copied().enumerate().any(|(row, arrangement)| {
                arrangement != self.bus_arrangement(direction, row, widened_output)
            }) {
                return kResultFalse;
            }
        }
        kResultOk
    }

    unsafe fn getBusArrangement(
        &self,
        direction: BusDirection,
        index: int32,
        arrangement: *mut SpeakerArrangement,
    ) -> tresult {
        if !is_direction(direction)
            || !(0..self.audio_bus_count(direction)).contains(&index)
            || arrangement.is_null()
            || self.detector_on_wrong_thread()
        {
            return kInvalidArgument;
        }
        if self.detector.is_some() {
            self.record(LOG_DETECTOR_ARRANGEMENT_READ);
        }
        let widened_output = self
            .detector
            .as_ref()
            .is_some_and(|detector| detector.ambiguous.load(Ordering::Relaxed));
        // SAFETY: `arrangement` is a valid out parameter.
        unsafe { *arrangement = self.bus_arrangement(direction, index as usize, widened_output) };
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
        if setup.is_null() || self.detector_on_wrong_thread() {
            return kInvalidArgument;
        }
        self.record(LOG_SETUP_PROCESSING);
        if let Some(detector) = &self.detector {
            detector.setup_complete.store(true, Ordering::Relaxed);
        }
        kResultOk
    }

    /// A start while already processing is a host leaving the state behind,
    /// which VST3 does not allow, so it is refused: a host that forgot a
    /// `setProcessing(0)` hears this class pass its next blocks through.
    unsafe fn setProcessing(&self, state: TBool) -> tresult {
        if state == 0 {
            self.processing.store(false, Ordering::Relaxed);
            return kResultOk;
        }
        if self.processing.swap(true, Ordering::Relaxed) {
            return kResultFalse;
        }
        kResultOk
    }

    /// Copy each input channel, scaled by `Level`, to the output channel of the
    /// same index, and silence any output channel past the input's width.
    /// Allocation- and lock-free.
    unsafe fn process(&self, data: *mut ProcessData) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: the host passes a live `ProcessData` for this call.
        let data = unsafe { &*data };
        // SAFETY: the input list is live for this call, or null.
        if let Some(changes) = unsafe { ComRef::from_raw(data.inputParameterChanges) } {
            // SAFETY: the current call's live input list.
            unsafe { self.adopt_level(changes) };
        }
        if data.numSamples <= 0 {
            return kResultOk;
        }
        let programme_row = if let Some(detector) = &self.detector {
            // SAFETY: the process call supplies the declared bus arrays.
            if !unsafe { self.detector_bus_tables_valid(data, detector) } {
                return kResultFalse;
            }
            DETECTOR_PROGRAMME_ROW
        } else {
            if data.numOutputs < 1 || data.outputs.is_null() {
                return kResultOk;
            }
            0
        };
        let level = f64::from_bits(self.level.load(Ordering::Relaxed)) as f32;
        // SAFETY: the output bus array has the validated programme row.
        let output = unsafe { data.outputs.add(programme_row) };
        // SAFETY: the programme descriptor is live for this call.
        let output = unsafe { &*output };
        // SAFETY: reading the union's 32-bit arm, the only size this class accepts.
        let out_table = unsafe { output.__field0.channelBuffers32 };
        if out_table.is_null() {
            return kResultOk;
        }
        let (in_table, in_width) = if data.numInputs < 1 || data.inputs.is_null() {
            (ptr::null_mut(), 0)
        } else {
            // SAFETY: the input bus array has the validated programme row.
            let input = unsafe { data.inputs.add(programme_row) };
            // SAFETY: the programme descriptor is live for this call.
            let input = unsafe { &*input };
            // SAFETY: as above, for the input bus.
            let table = unsafe { input.__field0.channelBuffers32 };
            (table, input.numChannels.max(0) as usize)
        };
        let frames = data.numSamples as usize;
        for channel in 0..output.numChannels.max(0) as usize {
            // SAFETY: `channel < numChannels`, inside the output channel table.
            let slot = unsafe { out_table.add(channel) };
            // SAFETY: `slot` points at an initialised entry of that table.
            let target = unsafe { *slot };
            if target.is_null() {
                continue;
            }
            // SAFETY: the host's channel buffer holds `numSamples` frames.
            let target = unsafe { std::slice::from_raw_parts_mut(target, frames) };
            let source = if in_table.is_null() || channel >= in_width {
                ptr::null_mut()
            } else {
                // SAFETY: `channel < in_width`, inside the input channel table.
                let slot = unsafe { in_table.add(channel) };
                // SAFETY: `slot` points at an initialised entry of that table.
                unsafe { *slot }
            };
            if source.is_null() {
                target.fill(0.0);
                continue;
            }
            // SAFETY: the host's channel buffer holds `numSamples` frames.
            let source = unsafe { std::slice::from_raw_parts(source, frames) };
            for (out, sample) in target.iter_mut().zip(source) {
                *out = sample * level;
            }
            if let Some(detector) = &self.detector {
                let row = KEY_A_ROW + channel;
                if detector.active_buses.load(Ordering::Relaxed) & (1 << row) != 0 {
                    // SAFETY: the validated input array includes this detector row.
                    let bus = unsafe { data.inputs.add(row) };
                    // SAFETY: the detector descriptor is live for this call.
                    let bus = unsafe { &*bus };
                    // SAFETY: this fixture accepts only 32-bit samples.
                    let table = unsafe { bus.__field0.channelBuffers32 };
                    // SAFETY: the mono table was validated before sample access.
                    let source = unsafe { *table };
                    // SAFETY: the active scratch covers the current block.
                    let samples = unsafe { std::slice::from_raw_parts(source, frames) };
                    let tag = if row == KEY_A_ROW { 2.0 } else { 4.0 };
                    for (out, sample) in target.iter_mut().zip(samples) {
                        *out += sample * tag;
                    }
                }
            }
        }
        kResultOk
    }

    unsafe fn getTailSamples(&self) -> uint32 {
        0
    }
}

impl Probe {
    /// Check the ABI shape before reading any samples. A missing table is a
    /// process refusal even on an inactive row, where the slots must be null.
    ///
    /// # Safety
    /// Non-null bus arrays and channel tables must cover the widths declared
    /// by the current process call.
    unsafe fn detector_bus_tables_valid(
        &self,
        data: &ProcessData,
        detector: &DetectorProbe,
    ) -> bool {
        let active_keys = detector.active_buses.load(Ordering::Relaxed);
        let widened_output = detector.widened_output.load(Ordering::Relaxed);
        for (direction, rows, count, active) in [
            (
                BusDirections_::kInput as BusDirection,
                data.inputs,
                data.numInputs,
                active_keys,
            ),
            (
                BusDirections_::kOutput as BusDirection,
                data.outputs,
                data.numOutputs,
                0,
            ),
        ] {
            if count != self.audio_bus_count(direction) || rows.is_null() {
                return false;
            }
            // SAFETY: the non-null bus array covers the validated row count.
            let rows: &[AudioBusBuffers] =
                unsafe { std::slice::from_raw_parts(rows, count as usize) };
            for (row, bus) in rows.iter().enumerate() {
                let width = self
                    .bus_arrangement(direction, row, widened_output)
                    .count_ones();
                if bus.numChannels != width as int32 {
                    return false;
                }
                // SAFETY: this fixture accepts only 32-bit samples.
                let table = unsafe { bus.__field0.channelBuffers32 };
                if table.is_null() {
                    return false;
                }
                // SAFETY: the table is non-null and the declared width matches the arrangement.
                let slots = unsafe { std::slice::from_raw_parts(table, width as usize) };
                let active = row == DETECTOR_PROGRAMME_ROW || active & (1 << row) != 0;
                if active {
                    if slots.iter().any(|slot| slot.is_null()) {
                        return false;
                    }
                } else if bus.silenceFlags != (1 << width) - 1
                    || slots.iter().any(|slot| !slot.is_null())
                {
                    return false;
                }
            }
        }
        true
    }
}
