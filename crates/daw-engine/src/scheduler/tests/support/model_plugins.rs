//! Shared test support.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
// @generated-imports-end

/// An instrument that declares latency: its material comes out `declared`
/// frames after the frame it was asked for, counting from the first frame
/// it processed.
///
/// A real latent instrument is late in exactly this way, and it is the
/// only fixture that can show whether the chain holds the strip's own
/// material to meet it: a generator that emits on the frame it is called
/// looks identical whether the pass-through was held or not.
pub(in crate::scheduler) struct LatentGenerator {
    pub(in crate::scheduler) declared: usize,
    pub(in crate::scheduler) processed: usize,
}

impl LatentGenerator {
    pub(in crate::scheduler) const fn new(declared: usize) -> Self {
        Self {
            declared,
            processed: 0,
        }
    }
}

impl NativePlugin for LatentGenerator {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            let value = if self.processed < self.declared {
                0.0
            } else {
                1.0
            };
            left[index] = value;
            right[index] = value;
            self.processed += 1;
        }
    }

    fn name(&self) -> &str {
        "latent-generator"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// An instrument whose sample names the frame it was produced on, counting
/// from the first frame it processed.
///
/// A constant emits the same number for ever, so it can show when a hold
/// opened but not which frame came out of it. Two constants on one strip
/// look identical to two lines sharing one; a ramp does not.
#[derive(Default)]
pub(in crate::scheduler) struct RampGenerator {
    pub(in crate::scheduler) next_frame: usize,
}

impl NativePlugin for RampGenerator {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            let value = self.next_frame as f32;
            left[index] = value;
            right[index] = value;
            self.next_frame += 1;
        }
    }

    fn name(&self) -> &str {
        "ramp-generator"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Really runs late: hands back what it was given `latency` frames ago,
/// filling the opening gap with silence, the way a lookahead limiter or an
/// FFT-window device does.
///
/// Compensation is only observable against a device that genuinely delays.
/// A stub that declared a latency it did not take would leave every
/// alignment assertion below passing on silence it never had to earn.
///
/// The declared figure is shared so a test can move it, which is what a
/// plugin flagging a latency change mid-session does. A change jumps the
/// read offset without clearing the ring, exactly as the graph's own line
/// does, so the two stay comparable across the change.
pub(in crate::scheduler) struct LatentPlugin {
    pub(in crate::scheduler) left_history: Vec<f32>,
    pub(in crate::scheduler) right_history: Vec<f32>,
    pub(in crate::scheduler) write: usize,
    pub(in crate::scheduler) latency: Arc<AtomicUsize>,
}

impl LatentPlugin {
    pub(in crate::scheduler) fn new(latency: Arc<AtomicUsize>, capacity: usize) -> Self {
        Self {
            left_history: vec![0.0; capacity + 1],
            right_history: vec![0.0; capacity + 1],
            write: 0,
            latency,
        }
    }
}

impl NativePlugin for LatentPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        let slots = self.left_history.len();
        let latency = self.latency.load(Ordering::Relaxed).min(slots - 1);
        let mut write = self.write;
        // At zero latency the read lands on the slot just written, so the
        // plugin is an identity rather than a special case.
        let mut read = (write + slots - latency) % slots;
        for index in 0..num_samples {
            self.left_history[write] = left[index];
            self.right_history[write] = right[index];
            left[index] = self.left_history[read];
            right[index] = self.right_history[read];
            write = (write + 1) % slots;
            read = (read + 1) % slots;
        }
        self.write = write;
    }

    fn name(&self) -> &str {
        "latent-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Counts the MIDI events actually handed to a device, so a burst that
/// was banked while the device ran nowhere is visible.
pub(in crate::scheduler) struct MidiCountingPlugin {
    pub(in crate::scheduler) received: Arc<AtomicUsize>,
}

impl NativePlugin for MidiCountingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        _num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.received
            .fetch_add(midi_events.len(), Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "midi-counting-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Adds a constant to whatever it is handed and counts every process call
/// and every MIDI event delivered, so which path drove the instance — and
/// how many times per block — is readable in the mix and in the counts.
pub(in crate::scheduler) struct CountingOffsetPlugin {
    pub(in crate::scheduler) offset: f32,
    pub(in crate::scheduler) calls: Arc<AtomicUsize>,
    pub(in crate::scheduler) midi_events: Arc<AtomicUsize>,
}

impl NativePlugin for CountingOffsetPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        self.calls.fetch_add(1, Ordering::Relaxed);
        for index in 0..num_samples {
            left[index] += self.offset;
            right[index] += self.offset;
        }
    }

    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.midi_events
            .fetch_add(midi_events.len(), Ordering::Relaxed);
        self.process_audio(left, right, num_samples);
    }

    fn name(&self) -> &str {
        "counting-offset-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// The same counted, offset-adding pass, from a body that must be run even
/// while no chain carries it — the Crumbs slot's answer
/// (`NativePlugin::runs_while_detached`). The count says whether the
/// scheduler ran it; the offset says whether whatever it rendered into
/// reached the mix.
pub(in crate::scheduler) struct DetachedDrainPlugin {
    pub(in crate::scheduler) inner: CountingOffsetPlugin,
}

impl NativePlugin for DetachedDrainPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        self.inner.process_audio(left, right, num_samples);
    }

    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        transport: &TransportState,
    ) {
        self.inner
            .process_with_events(left, right, num_samples, midi_events, transport);
    }

    fn name(&self) -> &str {
        "detached-drain-plugin"
    }

    fn runs_while_detached(&self) -> bool {
        true
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}
