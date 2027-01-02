//! The engine-facing hosted plugin slot and its NativePlugin processing path.

use super::lifecycle::SharedHostedPlugin;
#[cfg(test)]
use super::pending_parameters::PendingParameterQueue;
use super::pending_parameters::{PendingParameterUpdate, PENDING_PARAMETER_CAPACITY};
use super::transport::{host_midi_event, host_transport_from};
use daw_engine::midi::channel_message_shedding::push_keeping_held_events;
use daw_engine::midi_fx::MidiEventBuffer;
use daw_engine::plugin_slot::{
    AuxOutputBinding, DetectorBinding, MidiNoteEvent, NativePlugin, PluginAudioPorts,
    TransportState,
};
use daw_plugin_host::traits::{
    ClapAuxOutputBinding, ClapDetectorBinding, HostedAuxOutput, HostedAuxOutputBinding,
    Vst3AuxOutputBinding,
};
use daw_plugin_host::{HostMidiEvent, HostParameterOrigin, HostedPluginRuntime, HostedRuntime};
use std::sync::Arc;

/// Maximum block size the native engine produces (matches ClapWrapper activation).
///
/// Taken from the engine's own callback ceiling rather than restated, for the
/// same reason as [`MAX_MIDI_EVENTS`] below: scratch sized under the real
/// ceiling would truncate a block. `daw-plugin-host` cannot import the engine's
/// constant (no crate edge), so it restates the figure as
/// `clap_wrapper::MAX_BUFFER` — this assert welds that lockstep pair at
/// compile time, here where both are visible.
const MAX_BUFFER: usize = daw_engine::audio_thread::MAX_CALLBACK_FRAMES;
const _: () = assert!(MAX_BUFFER == daw_plugin_host::clap_wrapper::MAX_BUFFER);
/// Maximum MIDI events per block for the event-conversion scratch array.
///
/// The engine's own per-block buffer, so the array holds every event the
/// engine can hand over in one call. Sized under it, the packing would drop a
/// full block's tail — the notes latest in the block, silently and with no
/// counter — which is the whole reason the figure is taken from the engine
/// rather than restated here. The wrappers below hand the same events to the
/// plugin from their own preallocated lists, sized by the plugin host's
/// restatement of this figure; this assert welds that lockstep pair, so a list
/// sized under the engine's block cannot compile.
const MAX_MIDI_EVENTS: usize = daw_engine::midi_fx::MIDI_EVENT_BUFFER_CAPACITY;
const _: () = assert!(MAX_MIDI_EVENTS == daw_plugin_host::traits::MAX_MIDI_EVENTS_PER_BLOCK);

/// RT processing handle for a shared hosted plugin runtime.
pub struct HostedPluginSlot<Runtime = HostedRuntime> {
    plugin: Arc<SharedHostedPlugin<Runtime>>,
    /// Preallocated output scratch for left channel (avoids per-block Vec alloc on RT thread).
    out_l_scratch: Box<[f32; MAX_BUFFER]>,
    /// Preallocated output scratch for right channel.
    out_r_scratch: Box<[f32; MAX_BUFFER]>,
    /// Preallocated pending parameter drain scratch.
    pending_parameter_scratch: [PendingParameterUpdate; PENDING_PARAMETER_CAPACITY],
    pending_parameter_origins: [HostParameterOrigin; PENDING_PARAMETER_CAPACITY],
    /// Events accepted for this plugin but not yet delivered to it, oldest
    /// first.
    ///
    /// The scheduler clears the buffer it hands over the moment the dispatch
    /// returns, so this slot is the only place an unconsumed event can survive
    /// in. Two things put one here: a block the plugin could not be handed
    /// (non-RT control owned the access seam, or the instance is unloading or
    /// inactive), and a block whose events did not all fit the delivery
    /// scratch. Both drain at the head of the first block the plugin actually
    /// receives — the note-off a stuck key is waiting for is the event this
    /// exists for.
    retained_events: MidiEventBuffer,
}

impl<Runtime: HostedPluginRuntime> HostedPluginSlot<Runtime> {
    pub fn new(plugin: Arc<SharedHostedPlugin<Runtime>>) -> Self {
        let pending_parameter_scratch =
            [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];

        Self {
            plugin,
            out_l_scratch: Box::new([0.0f32; MAX_BUFFER]),
            out_r_scratch: Box::new([0.0f32; MAX_BUFFER]),
            pending_parameter_scratch,
            pending_parameter_origins: [HostParameterOrigin::Live; PENDING_PARAMETER_CAPACITY],
            retained_events: MidiEventBuffer::new(),
        }
    }

    /// Copy events onto the retention queue, oldest first.
    ///
    /// An event kept here is already late — its block has passed — so it is
    /// re-stamped to the head of whichever block finally delivers it. Keeping
    /// the original offset would name a sample inside a block that no longer
    /// exists, and the plugin is entitled to reject an event past its frame
    /// count. The queue is exactly one engine buffer deep, which is everything
    /// one dispatch can hand over declined. A second declined block arriving
    /// while it is still full sheds by the engine's one overflow rule —
    /// superseded channel values first, then the oldest standing ones, never a
    /// key or a pedal lift — and what it sheds or still cannot hold is counted
    /// on the plugin as dropped, because growing the queue would allocate here.
    fn retain_events(&mut self, events: &[MidiNoteEvent]) {
        let mut dropped = 0;
        for event in events {
            let late = MidiNoteEvent {
                frame_offset: 0,
                ..*event
            };
            dropped += push_keeping_held_events(&mut self.retained_events, late).lost();
        }
        if dropped > 0 {
            self.plugin.record_dropped_note_events(dropped as usize);
        }
    }
}

#[cfg(test)]
pub(super) fn drain_pending_parameters_for_process(
    pending_parameters: &PendingParameterQueue,
    scratch: &mut [PendingParameterUpdate; PENDING_PARAMETER_CAPACITY],
) -> usize {
    pending_parameters.drain(scratch)
}

// `'static` comes from `daw_engine::NativePlugin`, which carries its own
// `as_any`: the engine's slot registry is where a scheduler node's concrete type
// is recovered, and that is untouched here.
impl<Runtime: HostedPluginRuntime + 'static> NativePlugin for HostedPluginSlot<Runtime> {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], num_samples: usize) {
        let n = num_samples.min(MAX_BUFFER);
        let processed = self.plugin.with_process(|wrapper, pending_parameters| {
            let parameter_count = pending_parameters.drain_with_origins(
                &mut self.pending_parameter_scratch,
                &mut self.pending_parameter_origins,
            );
            wrapper
                .set_parameter_update_origins(&self.pending_parameter_origins[..parameter_count]);
            let inputs: [&[f32]; 2] = [&left[..n], &right[..n]];
            let out_l = &mut self.out_l_scratch;
            let out_r = &mut self.out_r_scratch;
            {
                let mut outputs: [&mut [f32]; 2] = [&mut out_l[..n], &mut out_r[..n]];
                if parameter_count == 0 {
                    wrapper.process(&inputs, &mut outputs, n);
                } else {
                    wrapper.process_with_parameter_updates(
                        &inputs,
                        &mut outputs,
                        n,
                        &self.pending_parameter_scratch[..parameter_count],
                    );
                }
            }
            left[..n].copy_from_slice(&out_l[..n]);
            right[..n].copy_from_slice(&out_r[..n]);
        });

        if processed.is_none() {
            // Non-RT state/editor control owns the plugin, or it is unloading
            // or inactive: the block passes through as-is, and is counted. Its
            // parameter writes stay queued, late, for the next block's head.
            self.plugin.pending_parameters.mark_pending_late();
            self.plugin.record_unserved_block();
        }
    }

    fn process_with_events(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        transport: &TransportState,
    ) {
        self.process_with_ports(
            left,
            right,
            num_samples,
            midi_events,
            transport,
            PluginAudioPorts::default(),
        );
    }

    fn process_with_ports(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        num_samples: usize,
        midi_events: &[MidiNoteEvent],
        transport: &TransportState,
        ports: PluginAudioPorts<'_>,
    ) {
        let n = num_samples.min(MAX_BUFFER);

        // Stage the block's deliverable set, oldest first: events kept over
        // from a block this plugin could not be handed or that could not all
        // fit, then this block's own events up to the room left. The engine's
        // per-event frame offset travels with the note: dropping it here would
        // collapse a block's timing onto its first frame, whatever the wrapper
        // below does with it.
        let retained_count = self.retained_events.len();
        let fresh_capacity = MAX_MIDI_EVENTS - retained_count;
        let fresh_staged_count = midi_events.len().min(fresh_capacity);

        let mut event_buf = [HostMidiEvent::default(); MAX_MIDI_EVENTS];
        for (slot, event) in event_buf.iter_mut().zip(self.retained_events.iter()) {
            *slot = host_midi_event(event);
        }
        for (slot, event) in event_buf[retained_count..]
            .iter_mut()
            .zip(midi_events)
            .take(fresh_staged_count)
        {
            *slot = host_midi_event(event);
        }
        let count = retained_count + fresh_staged_count;

        let host_transport = host_transport_from(transport);

        let processed = self.plugin.with_process(|wrapper, pending_parameters| {
            // Refills a preallocated event in place — no allocation here.
            wrapper.set_transport(host_transport);
            let parameter_count = pending_parameters.drain_with_origins(
                &mut self.pending_parameter_scratch,
                &mut self.pending_parameter_origins,
            );
            wrapper
                .set_parameter_update_origins(&self.pending_parameter_origins[..parameter_count]);
            let inputs: [&[f32]; 2] = [&left[..n], &right[..n]];
            let out_l = &mut self.out_l_scratch;
            let out_r = &mut self.out_r_scratch;
            {
                let mut outputs: [&mut [f32]; 2] = [&mut out_l[..n], &mut out_r[..n]];
                let detector = ports.detector.map(|input| {
                    (
                        match input.binding {
                            DetectorBinding::Clap { layout, channel } => {
                                daw_plugin_host::HostedDetectorBinding::Clap(ClapDetectorBinding {
                                    layout,
                                    channel,
                                })
                            }
                            DetectorBinding::Vst3 { token } => {
                                daw_plugin_host::HostedDetectorBinding::Vst3(token)
                            }
                        },
                        input.samples,
                    )
                });
                let midi = &event_buf[..count];
                let parameters = &self.pending_parameter_scratch[..parameter_count];
                if ports.auxiliary.iter().any(Option::is_some) {
                    let auxiliary = ports.auxiliary.map(|destination| {
                        destination.map(|output| HostedAuxOutput {
                            binding: match output.binding {
                                AuxOutputBinding::Clap { layout, channels } => {
                                    HostedAuxOutputBinding::Clap(ClapAuxOutputBinding {
                                        layout,
                                        channels,
                                    })
                                }
                                AuxOutputBinding::Vst3 { token, channels } => {
                                    HostedAuxOutputBinding::Vst3(Vst3AuxOutputBinding {
                                        token,
                                        channels,
                                    })
                                }
                            },
                            mix_enabled: output.mix_enabled,
                            activation_invalidated: output.activation_invalidated,
                            left: output.left,
                            right: output.right,
                        })
                    });
                    wrapper.process_with_aux_outputs(
                        &inputs,
                        &mut outputs,
                        n,
                        midi,
                        parameters,
                        auxiliary,
                    );
                } else {
                    wrapper.process_with_detector(
                        &inputs,
                        &mut outputs,
                        n,
                        midi,
                        parameters,
                        detector,
                    );
                }
            }
            left[..n].copy_from_slice(&out_l[..n]);
            right[..n].copy_from_slice(&out_r[..n]);
        });

        match processed {
            Some(()) => {
                // Everything staged was delivered. What was staged over is the
                // tail of a dispatch longer than one block's delivery scratch,
                // and it drains the same way: at the head of the next block.
                self.retained_events.clear();
                self.retain_events(&midi_events[fresh_staged_count..]);
            }
            None => {
                // Non-RT state/editor control owns the plugin, or the instance
                // is unloading or inactive: the block was bypassed and the
                // runtime consumed nothing. The scheduler has already cleared
                // the buffer it handed over, so this queue is the events' only
                // remaining copy — the staged prefix is still exactly what the
                // retention array holds, and this block's events go back
                // behind it: the staged ones fit, and any the queue cannot
                // hold are counted as dropped.
                // Its parameter writes are late the same way the notes are.
                self.retain_events(midi_events);
                self.plugin.pending_parameters.mark_pending_late();
                self.plugin.record_unserved_block();
            }
        }
    }

    fn apply_parameter_on_audio_thread(&mut self, id: u32, value: f64, sample_offset: u32) -> bool {
        self.plugin
            .enqueue_parameter_on_audio_thread(id, value, sample_offset)
    }

    fn write_live_parameter_on_audio_thread(&mut self, id: u32, value: f64) -> bool {
        if !value.is_finite() {
            return false;
        }
        self.plugin
            .with_process(|wrapper, pending| {
                if !wrapper.accepts_live_parameter_touch() {
                    return false;
                }
                pending.enqueue(id, value, 0).is_ok()
            })
            .unwrap_or(false)
    }

    fn parameter_event_generation(&self) -> Option<u64> {
        Some(self.plugin.parameter_event_generation())
    }

    fn acquire_parameter_on_audio_thread(&mut self, id: u32, value: f64) -> bool {
        self.plugin
            .with_process(|wrapper, pending| {
                if !wrapper.accepts_live_parameter_touch() {
                    return false;
                }
                pending.acquire_live(id, value, || wrapper.acquire_parameter_on_audio_thread(id))
            })
            .unwrap_or(false)
    }

    fn name(&self) -> &str {
        self.plugin.name()
    }

    /// The plugin's own answer, not the slot's assumption.
    ///
    /// This used to be a hardcoded `true`, which routed notes to every effect in
    /// the rack. A VST3 plugin that declares no event input bus is entitled to
    /// treat an event list as a host fault, so the answer has to come from the
    /// plugin.
    fn accepts_midi(&self) -> bool {
        self.plugin.accepts_midi()
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}
