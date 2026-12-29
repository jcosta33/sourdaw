//! The native input capture bus: registration, delivery and pruning.

use crate::plugin_slot::CaptureInputBlock;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::effects::table::CRUMBS_CAPTURE_RESERVE;
use crate::scheduler::engine::AudioScheduler;

impl AudioScheduler {
    /// Put an id on the input bus, or refuse and count it.
    ///
    /// Two refusals, both last-line: the bus is reserved once at
    /// [`CRUMBS_CAPTURE_RESERVE`] and may not grow on the callback, and a
    /// duplicate would hand one plugin the same block twice per chunk — which
    /// a recorder writes as doubled audio rather than as an error.
    ///
    /// The id is not resolved here. A fenced batch may carry this command and
    /// the `AddPlugin` that creates its target in either order, so requiring
    /// the effect to exist would refuse half the valid orderings; delivery
    /// resolves the id instead, every chunk, and skips one that names nothing.
    pub(in crate::scheduler) fn register_capture_consumer(&mut self, id: usize) {
        if self.capture_consumers.len() == CRUMBS_CAPTURE_RESERVE
            || self.capture_consumers.contains(&id)
        {
            self.midi_rt_diagnostics.record_capture_consumer_refusal(1);
            return;
        }

        self.capture_consumers.push(id);
    }

    /// Take an id off the input bus. An absent id frees nothing and refuses
    /// nothing: an unregister may follow the plugin's own removal, which has
    /// already pruned it.
    pub(in crate::scheduler) fn unregister_capture_consumer(&mut self, id: usize) {
        if let Some(slot) = self.capture_consumers.iter().position(|held| *held == id) {
            self.capture_consumers.swap_remove(slot);
        }
    }

    /// Hand one render chunk of captured device audio to every registered
    /// consumer.
    ///
    /// Called by the render callback before the block that chunk renders, and
    /// only while an input stream is actually feeding it: an engine with no
    /// input device delivers nothing rather than delivering silence, because
    /// a missing device is not a gap in a take.
    ///
    /// The block is shared read-only, so every consumer sees the same samples.
    /// An id resolving to no effect, or to one whose instance is a built-in
    /// with no input tap, takes nothing — and a block no consumer took is
    /// counted, because a bus that delivers to nobody is a recorder writing
    /// silence with nothing to say why.
    #[inline]
    pub fn deliver_capture(&mut self, block: CaptureInputBlock<'_>) {
        if self.capture_consumers.is_empty() {
            return;
        }

        if !block.served {
            self.midi_rt_diagnostics.record_capture_input_underrun(1);
        }

        let Self {
            capture_consumers,
            effect_index,
            effects,
            midi_rt_diagnostics,
            ..
        } = self;
        let mut taken = false;
        for id in capture_consumers.iter().copied() {
            let Some(effect) = effect_index
                .lookup(id)
                .and_then(|slot| effects.get_mut(slot))
            else {
                continue;
            };
            if let PluginCore::Native(plugin) = &mut effect.instance {
                plugin.process_capture_input(block);
                taken = true;
            }
        }

        if !taken {
            midi_rt_diagnostics.record_capture_blocks_dropped(1);
        }
    }
}
