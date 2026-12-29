//! Shared test support.

// @generated-imports-begin
use std::any::Any;
use std::sync::Arc;
use std::sync::Mutex;

use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
// @generated-imports-end

/// Stands in for a hosted plugin's parameter queue: it records every write
/// the audio thread hands it, and answers the way the test needs — a plugin
/// that took the write, or one that refused it.
pub(in crate::scheduler) struct ParameterRecordingPlugin {
    pub(in crate::scheduler) queued: QueuedParameters,
    pub(in crate::scheduler) offsets: QueuedOffsets,
    pub(in crate::scheduler) accepts: bool,
}

impl NativePlugin for ParameterRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn apply_parameter_on_audio_thread(
        &mut self,
        id: u32,
        value: f64,
        sample_offset: u32,
    ) -> bool {
        self.queued
            .lock()
            .expect("the parameter log")
            .push((id, value));
        self.offsets
            .lock()
            .expect("the offset log")
            .push((id, value, sample_offset));
        self.accepts
    }

    fn name(&self) -> &str {
        "parameter-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

pub(in crate::scheduler) fn parameter_recording_plugin(accepts: bool) -> (Box<dyn NativePlugin>, QueuedParameters) {
    let (plugin, queued, _offsets) = offset_recording_plugin(accepts);
    (plugin, queued)
}

/// The same recording plugin, also handing back the log of the sample
/// offset each write was queued at.
pub(in crate::scheduler) fn offset_recording_plugin(
    accepts: bool,
) -> (Box<dyn NativePlugin>, QueuedParameters, QueuedOffsets) {
    let queued = Arc::new(Mutex::new(Vec::new()));
    let offsets = Arc::new(Mutex::new(Vec::new()));
    (
        Box::new(ParameterRecordingPlugin {
            queued: Arc::clone(&queued),
            offsets: Arc::clone(&offsets),
            accepts,
        }),
        queued,
        offsets,
    )
}

/// Scales whatever it is handed, so a chain's position in the graph is
/// visible in the mix rather than only in the graph's own bookkeeping.
pub(in crate::scheduler) struct ScalingPlugin {
    pub(in crate::scheduler) factor: f32,
}

impl NativePlugin for ScalingPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            left[index] *= self.factor;
            right[index] *= self.factor;
        }
    }

    fn name(&self) -> &str {
        "scaling-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Emits with no input, standing in for a device with a tail: a reverb or
/// a delay still sounding after the material that fed it has stopped.
pub(in crate::scheduler) struct TailPlugin {
    pub(in crate::scheduler) value: f32,
}

impl NativePlugin for TailPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            left[index] += self.value;
            right[index] += self.value;
        }
    }

    fn name(&self) -> &str {
        "tail-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// An instrument: it emits material of its own and overwrites whatever
/// buffer it is handed, which is why a chain sums a generator's output in
/// rather than running it in place.
pub(in crate::scheduler) struct ConstantGenerator {
    pub(in crate::scheduler) value: f32,
}

impl NativePlugin for ConstantGenerator {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            left[index] = self.value;
            right[index] = self.value;
        }
    }

    fn name(&self) -> &str {
        "constant-generator"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// How many notes one [`FrameRecordingInstrument`] can log.
///
/// The log is reserved to it up front because this fixture also runs
/// inside the render allocation guard, where a growing `Vec` would be the
/// allocation the guard exists to catch.
pub(in crate::scheduler) const RECORDED_NOTE_CAPACITY: usize = 64;

/// The `(parameter id, value)` writes a recording plugin has accepted.
pub(in crate::scheduler) type QueuedParameters = Arc<Mutex<Vec<(u32, f64)>>>;

/// The `(parameter id, value, sample offset)` writes a recording plugin
/// was handed, in the order the scheduler handed them.
pub(in crate::scheduler) type QueuedOffsets = Arc<Mutex<Vec<(u32, f64, u32)>>>;

/// One note as an instrument received it: the absolute frame it landed
/// on, which note it named, and whether it pressed or released.
pub(in crate::scheduler) type RecordedNote = (u64, u8, bool);

/// The same note with the channel it was addressed to, which is what a
/// release has to name to lift the key its note-on pressed.
pub(in crate::scheduler) type AddressedNote = (u64, u8, i16, bool);

/// An instrument that records every note it receives: the frames it has
/// already been asked to render, plus the event's own offset inside the
/// block it arrived in, with the note and its direction.
///
/// A chain device is called once per rendered span, in the order the spans
/// render; a master insert is called once per callback. Either way the
/// frames this fixture has already processed are where the call it is in
/// begins in the stream the harness drove, so a block-local stamp reads
/// back as a position a test can name — which is the only vantage a plugin
/// has on one.
pub(in crate::scheduler) struct FrameRecordingInstrument {
    pub(in crate::scheduler) processed: u64,
    pub(in crate::scheduler) received: Arc<Mutex<Vec<AddressedNote>>>,
}

impl FrameRecordingInstrument {
    pub(in crate::scheduler) fn with_log() -> (Box<dyn NativePlugin>, Arc<Mutex<Vec<AddressedNote>>>) {
        let received = Arc::new(Mutex::new(Vec::with_capacity(RECORDED_NOTE_CAPACITY)));
        let instrument = Box::new(Self {
            processed: 0,
            received: Arc::clone(&received),
        });
        (instrument, received)
    }
}

impl NativePlugin for FrameRecordingInstrument {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], num_samples: usize) {
        self.processed += num_samples as u64;
    }

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        let mut received = self.received.lock().expect("the received note log");
        for event in midi_events {
            received.push((
                self.processed + u64::from(event.frame_offset),
                event.note,
                event.channel,
                event.is_note_on,
            ));
        }
        drop(received);
        self.processed += num_samples as u64;
    }

    fn name(&self) -> &str {
        "frame-recording-instrument"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}
