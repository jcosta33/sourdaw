//! Per-device audio dispatch for the registered processing cores.
//!
//! Every built-in body owns its own process path; this module names the one
//! place that decides which body receives the block and whether that body
//! consumed its queued events.

use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::CaptureInputBlock;
use crate::plugin_slot::ClapAuxOutputs;
use crate::plugin_slot::DetectorInput;
use crate::plugin_slot::MidiNoteEvent;
use crate::plugin_slot::PluginAudioPorts;
use crate::plugin_slot::TransportState;
use crate::scheduler::devices::registry::PluginCore;

/// The audio pair and plugin ports one device pass is handed.
pub(in crate::scheduler) struct DeviceAudioSpan<'a> {
    pub(in crate::scheduler) left: &'a mut [f32],
    pub(in crate::scheduler) right: &'a mut [f32],
    pub(in crate::scheduler) frames: usize,
    pub(in crate::scheduler) detector: Option<DetectorInput<'a>>,
    pub(in crate::scheduler) auxiliary: ClapAuxOutputs<'a>,
}

impl PluginCore {
    /// Run the dry-pass input rule this device owns.
    ///
    /// Only the Transient Shaper's bypassed pass scrubs non-finite input, to
    /// match the engine's own process path. Every other body's dry pass leaves
    /// its input untouched.
    #[inline]
    pub(in crate::scheduler) fn sanitize_dry_input(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
    ) {
        if let Self::TransientShaper(body) = self {
            body.sanitize_dry_input(left, right, frames);
        }
    }

    /// Hand one captured input chunk to this core, answering whether it took it.
    ///
    /// Only a hosted native body takes the input bus; a built-in has no input
    /// tap and answers `false`, so a bus nothing took is still counted.
    #[inline]
    pub(in crate::scheduler) fn deliver_capture_input(
        &mut self,
        block: CaptureInputBlock<'_>,
    ) -> bool {
        let Self::Native(plugin) = self else {
            return false;
        };
        plugin.process_capture_input(block);
        true
    }

    /// Run one block through the body this core holds.
    ///
    /// Returns whether the body consumed the event slice. Instruments and
    /// hosted plugins always do, and the caller clears the block-local queue
    /// only for those bodies; an effect that does not consume events keeps
    /// them for its own later pass, exactly as the previous direct match did.
    #[inline]
    pub(in crate::scheduler) fn process_block(
        &mut self,
        DeviceAudioSpan {
            left,
            right,
            frames,
            detector,
            auxiliary,
        }: DeviceAudioSpan<'_>,
        events: &[MidiNoteEvent],
        transport: &TransportState,
        diagnostics: &mut ActiveMidiRtDiagnostics,
        resting_enabled: bool,
    ) -> bool {
        let ports = PluginAudioPorts {
            detector,
            auxiliary,
        };
        match self {
            Self::TransientShaper(body) => {
                body.process(left, right, frames);
                false
            }
            Self::StockEq(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::StockFilter(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::StockGain(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::StockDelay(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::StockBitcrusher(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::StockModulation(body) => {
                body.process_with_resting(left, right, frames, resting_enabled);
                false
            }
            Self::Knead(engine) => {
                engine.process_block(left, right);
                false
            }
            Self::Fermenter(body) => {
                body.process_with_resting(
                    left,
                    right,
                    frames,
                    events,
                    diagnostics,
                    resting_enabled,
                );
                true
            }
            Self::GrandBoule(body) => {
                body.process_with_resting(
                    left,
                    right,
                    frames,
                    events,
                    diagnostics,
                    resting_enabled,
                );
                true
            }
            Self::Gluten(body) => {
                body.process(left, right);
                false
            }
            Self::Crust(body) => {
                body.process(left, right);
                false
            }
            Self::Grinder(body) => {
                body.process(left, right);
                false
            }
            Self::Bacteria(body) => {
                body.process(left, right);
                false
            }
            Self::Proof(body) => {
                body.process(left, right);
                false
            }
            Self::DutchOven(body) => {
                body.process(left, right);
                false
            }
            Self::Scoring(body) => {
                body.process(left, right);
                false
            }
            Self::Toaster(body) => {
                body.process_with_resting(left, right, frames, events, resting_enabled);
                true
            }
            Self::Levain(body) => {
                body.process(left, right, frames, events);
                true
            }
            Self::Native(plugin) => {
                // Every block goes through `process_with_events`, whatever the
                // MIDI density: an audio effect that never sees a note still needs
                // tempo, position and play state, and a transport cached from the
                // last note-bearing block goes stale the moment the tempo or the
                // playhead moves. The event slice is the block's honest set —
                // empty most blocks for an effect — so transport delivery never
                // rides a dummy note.
                plugin.process_with_ports(left, right, frames, events, transport, ports);
                true
            }
        }
    }
}
