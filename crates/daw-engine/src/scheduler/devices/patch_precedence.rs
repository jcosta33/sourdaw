//! The patch ordering each built-in body declares, in one exhaustive table.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::effects::bacteria::BACTERIA_PATCH_PRECEDENCE;
use crate::scheduler::devices::effects::crust::CRUST_PATCH_PRECEDENCE;
use crate::scheduler::devices::effects::dutch_oven::DUTCH_OVEN_PATCH_PRECEDENCE;
use crate::scheduler::devices::effects::gluten::GLUTEN_MACRO_KEYS;
use crate::scheduler::devices::effects::grinder::GRINDER_PATCH_PRECEDENCE;
use crate::scheduler::devices::effects::proof::PROOF_PATCH_PRECEDENCE;
use crate::scheduler::devices::instruments::levain::LEVAIN_PATCH_PRECEDENCE;
use crate::scheduler::devices::instruments::toaster::TOASTER_PATCH_PRECEDENCE;
use crate::scheduler::devices::patch::LAYER_ROUTING_KEY;

impl BuiltinEffectType {
    /// The names that must land on this built-in before every other entry
    /// in a patch, in the order they must land — because writing one of
    /// them rewrites other names the same patch may also carry, and a
    /// record off the wire has no order of its own to guarantee that
    /// happens.
    ///
    /// The body is what states this: only it knows which of its own names
    /// alias others, so [`precedence_first`] never carries that knowledge
    /// itself and cannot drift from what [`FermenterBody::load_patch`] or
    /// [`GlutenBody::load_patch`] or [`CrustBody::load_patch`] or
    /// [`GrinderBody::load_patch`] or [`BacteriaBody::load_patch`] or
    /// [`ProofBody::load_patch`] actually does.
    pub fn patch_precedence(self) -> &'static [&'static str] {
        match self {
            Self::Fermenter => &[LAYER_ROUTING_KEY],
            Self::Gluten => GLUTEN_MACRO_KEYS,
            Self::Crust => CRUST_PATCH_PRECEDENCE,
            Self::Grinder => GRINDER_PATCH_PRECEDENCE,
            Self::Bacteria => BACTERIA_PATCH_PRECEDENCE,
            Self::Proof => PROOF_PATCH_PRECEDENCE,
            Self::DutchOven => DUTCH_OVEN_PATCH_PRECEDENCE,
            Self::Toaster => TOASTER_PATCH_PRECEDENCE,
            Self::Levain => LEVAIN_PATCH_PRECEDENCE,
            Self::Knead
            | Self::GrandBoule
            | Self::Scoring
            | Self::TransientShaper
            | Self::StockEq
            | Self::StockFilter
            | Self::StockGain
            | Self::StockDelay
            | Self::StockBitcrusher
            | Self::StockModulation(_) => &[],
        }
    }
}
