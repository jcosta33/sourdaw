//! Shared test support.

// @generated-imports-begin
use std::any::Any;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;

use rtrb::RingBuffer;

use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::NativePlugin;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::RetiredGraphObjects;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::engine::AudioScheduler;
// @generated-imports-end

/// The pre-built built-in instance an `AddEffect`/`AddDetachedEffect` test
/// sender pushes: built on the test (control) side, as the real senders build
/// theirs, never by the drain that applies the command.
pub(in crate::scheduler) fn knead_instance() -> PluginCore {
    PluginCore::builtin(BuiltinEffectType::Knead, 48_000.0).unwrap()
}

pub(in crate::scheduler) struct FakeNativePlugin {
    pub(in crate::scheduler) value: f32,
}

pub(in crate::scheduler) struct MidiRecordingPlugin {
    pub(in crate::scheduler) received_event_count: Arc<AtomicUsize>,
    pub(in crate::scheduler) received_channel_sum: Arc<AtomicUsize>,
}

pub(in crate::scheduler) struct DropTrackingPlugin {
    pub(in crate::scheduler) dropped_tx: mpsc::Sender<thread::ThreadId>,
    pub(in crate::scheduler) panic_on_drop: bool,
}

pub(in crate::scheduler) struct AffinePlugin {
    pub(in crate::scheduler) factor: f32,
    pub(in crate::scheduler) offset: f32,
}

pub(in crate::scheduler) fn drop_tracking_plugin(
    dropped_tx: &mpsc::Sender<thread::ThreadId>,
    panic_on_drop: bool,
) -> Box<dyn NativePlugin> {
    Box::new(DropTrackingPlugin {
        dropped_tx: dropped_tx.clone(),
        panic_on_drop,
    })
}

pub(in crate::scheduler) fn push_drop_tracking_plugin(
    command_tx: &mut rtrb::Producer<GraphCommand>,
    id: usize,
    dropped_tx: &mpsc::Sender<thread::ThreadId>,
    panic_on_drop: bool,
) {
    let plugin = drop_tracking_plugin(dropped_tx, panic_on_drop);
    assert!(command_tx
        .push(GraphCommand::AddPlugin(id, plugin, None))
        .is_ok());
}

impl Drop for DropTrackingPlugin {
    fn drop(&mut self) {
        self.dropped_tx
            .send(thread::current().id())
            .expect("drop observer should remain connected");
        if self.panic_on_drop {
            panic!("plugin destructor panic");
        }
    }
}

impl NativePlugin for DropTrackingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn name(&self) -> &str {
        "drop-tracking-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

impl NativePlugin for FakeNativePlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for index in 0..num_samples {
            left[index] = self.value;
            right[index] = self.value;
        }
    }

    fn name(&self) -> &str {
        "fake-native-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

impl NativePlugin for AffinePlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        for sample in 0..num_samples {
            left[sample] = left[sample] * self.factor + self.offset;
            right[sample] = right[sample] * self.factor + self.offset;
        }
    }

    fn name(&self) -> &str {
        "affine-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

impl NativePlugin for MidiRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        _num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        self.received_event_count
            .fetch_add(midi_events.len(), Ordering::Relaxed);
        let channel_sum = midi_events
            .iter()
            .map(|event| event.channel as usize)
            .sum::<usize>();
        self.received_channel_sum
            .fetch_add(channel_sum, Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "midi-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

/// Records the velocities that reach a device, so a MIDI FX chain's
/// rewriting is observable without touching the effect's own state.
pub(in crate::scheduler) struct VelocityRecordingPlugin {
    pub(in crate::scheduler) received_velocity_sum: Arc<AtomicUsize>,
}

impl NativePlugin for VelocityRecordingPlugin {
    fn process_audio(&mut self, _left: &mut [f32], _right: &mut [f32], _num_samples: usize) {}

    fn process_with_events(
        &mut self,
        _left: &mut [f32],
        _right: &mut [f32],
        _num_samples: usize,
        midi_events: &[MidiNoteEvent],
        _transport: &TransportState,
    ) {
        let velocity_sum = midi_events
            .iter()
            .map(|event| event.velocity as usize)
            .sum::<usize>();
        self.received_velocity_sum
            .fetch_add(velocity_sum, Ordering::Relaxed);
    }

    fn name(&self) -> &str {
        "velocity-recording-plugin"
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}

pub(in crate::scheduler) fn create_scheduler() -> (
    rtrb::Producer<GraphCommand>,
    AudioScheduler,
    rtrb::Consumer<RetiredGraphObjects>,
) {
    let (command_tx, command_rx) = RingBuffer::new(16);
    let (retired_tx, retired_rx) = RingBuffer::new(16);
    let scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);
    (command_tx, scheduler, retired_rx)
}
