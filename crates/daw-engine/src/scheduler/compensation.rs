//! Plugin-delay-compensation bookkeeping for the scheduler effect table.

use crate::pdc::CompensationDelay;
use crate::pdc::MAX_COMPENSATION_FRAMES;
use crate::scheduler::effects::effect::ActiveEffect;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::effects::table::IdSlotIndex;
use crate::scheduler::engine::AudioScheduler;
use crate::timeline::CompensationDevices;

impl AudioScheduler {
    /// Re-aim every route's compensation delay at the graph as it now stands.
    ///
    /// The topology walk belongs to the graph while the declared latencies and
    /// the generators' input holds belong to this table, so the graph is handed
    /// a borrow of the table rather than a copy of it. Bypassed devices count
    /// whatever their slot declares: bypass keeps latency, so an A/B never
    /// moves the mix — except where the bypass moved the declaration itself
    /// ([`ActiveEffect::refresh_declared_latency`]), which this pass reads as
    /// any other moved figure.
    ///
    /// The declared figures are also what says whether the ceiling cut a dry
    /// line short, and the graph never sees them — it sees what a chain sums
    /// to. A strip carrying one device past the ceiling clamps no route line
    /// at all, so the count is started here, from the table that holds the
    /// declarations, and recounted on every pass so it falls again with them.
    /// Only a placed device runs a line the ceiling can cut short: a detached
    /// one is fed and read by no chain and adds nothing to any summing point's
    /// depth, so its declaration is a claim about a line nothing is running.
    pub(in crate::scheduler) fn recompute_compensation(&mut self) {
        let Self {
            effects,
            effect_index,
            timeline,
            ..
        } = self;

        let clamped_devices = effects
            .iter()
            .filter(|effect| effect.placement != EffectPlacement::Detached)
            .filter(|effect| effect.latency_frames > MAX_COMPENSATION_FRAMES)
            .count();

        timeline.compensate(
            clamped_devices,
            &mut CompensationTable {
                effects,
                effect_index,
            },
        );
    }
}
/// Answers one compensation pass over the scheduler's device table.
///
/// The pass reads a declared latency and re-aims a generator's input hold, so
/// it borrows the table once rather than through two closures that would need
/// the shared and the exclusive borrow of it at the same time.
pub(in crate::scheduler) struct CompensationTable<'a> {
    effects: &'a mut Vec<ActiveEffect>,
    effect_index: &'a IdSlotIndex,
}

impl CompensationTable<'_> {
    pub(in crate::scheduler) fn effect_mut(
        &mut self,
        effect_id: usize,
    ) -> Option<&mut ActiveEffect> {
        let slot = self.effect_index.lookup(effect_id)?;
        self.effects.get_mut(slot)
    }
}

impl CompensationDevices for CompensationTable<'_> {
    fn device_latency(&self, effect_id: usize) -> usize {
        self.effect_index
            .lookup(effect_id)
            .and_then(|slot| self.effects.get(slot))
            .map_or(0, |effect| effect.latency_frames)
    }

    fn aim_generator(&mut self, effect_id: usize, depth: usize) -> bool {
        self.effect_mut(effect_id)
            .and_then(|effect| effect.input_hold.as_mut())
            .is_some_and(|hold| hold.set_delay(depth))
    }
}

impl AudioScheduler {
    /// Install the input hold a splice shipped on the device that splice
    /// placed, and answer with whichever line is now spare.
    ///
    /// A splice that was refused, or that named an effect the table does not
    /// hold, installs nothing: its line is spare on arrival. Either way the
    /// spare leaves over the retirement channel rather than being freed on the
    /// callback (ADR 0020).
    pub(in crate::scheduler) fn spare_input_hold(
        &mut self,
        effect_id: usize,
        spliced: bool,
        hold: Option<Box<CompensationDelay>>,
    ) -> Option<Box<CompensationDelay>> {
        if !spliced {
            return hold;
        }
        match self.effect_mut(effect_id) {
            Some(effect) => effect.take_input_hold(hold),
            None => hold,
        }
    }
}
