//! Lock-free Messaging and Task Schedule for the native audio engine.
//!
//! The scheduler is split by owner: `engine` holds the callback's owned state,
//! `telemetry` the control-side channels, `commands` the graph command
//! protocol and its handlers, `drain` the callback's application order,
//! `effects` the per-effect table and its MIDI lifecycle, `devices` the
//! built-in bodies and their dispatch, and `render`/`callback` the block path.
//! `midi` orchestrates the existing MIDI owners rather than restating them.

mod callback;
mod capture;
mod commands;
mod compensation;
mod device_chain;
mod devices;
mod drain;
mod effects;
mod engine;
mod midi;
mod midi_fx_kind;
mod midi_rules;
mod render;
mod retirement;
mod telemetry;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod timeline_tests;

pub use self::commands::protocol::{GraphCommand, LoopInstallMode, RetiredGraphObjects};
pub use self::devices::builtin_type::BuiltinEffectType;
pub use self::devices::effects::bacteria::BacteriaBody;
pub use self::devices::effects::crust::CrustBody;
pub use self::devices::effects::dutch_oven::DutchOvenBody;
pub use self::devices::effects::gluten::GlutenBody;
pub use self::devices::effects::grinder::GrinderBody;
pub use self::devices::effects::grinder::GrinderModelUpdate;
pub use self::devices::effects::proof::ProofBody;
pub use self::devices::effects::stock::StockGainBody;
pub use self::devices::effects::transient_shaper::TransientShaperBody;
pub use self::devices::instruments::fermenter::{
    FermenterBody, FermenterReading, FermenterTelemetry, FERMENTER_TELEMETRY_SCOPE_FRAMES,
};
pub use self::devices::instruments::grand_boule::constants::GrandBoulePreviewEvent;
pub use self::devices::instruments::grand_boule::GrandBouleBody;
pub use self::devices::instruments::levain::LevainBody;
pub use self::devices::instruments::toaster::ToasterBody;
pub use self::devices::patch::precedence_first;
pub use self::devices::registry::PluginCore;
pub use self::devices::scoring::{ScoringBody, ScoringReading, ScoringTelemetry};
pub use self::effects::table::{
    CRUMBS_CAPTURE_RESERVE, EFFECT_TABLE_CAPACITY, HOSTED_PLUGIN_RESERVE,
    TIMELINE_CHAIN_SLOT_BUDGET,
};
pub use self::engine::AudioScheduler;
pub use self::midi_fx_kind::MidiFxKind;
pub use self::telemetry::{
    GraphProgressReader, GraphProgressSnapshot, MeterReader, MeterSnapshot, StripPeak,
    TransportPositionReader, TransportPositionSnapshot,
};
pub use crate::stock_bitcrusher::StockBitcrusherBody;
pub use crate::stock_delay::StockDelayBody;
pub use crate::stock_eq::StockEqBody;
pub use crate::stock_filter::StockFilterBody;
pub use crate::stock_modulation::{StockModulationBody, StockModulationKind};
pub use crate::timeline::PanLaw;

pub(crate) use self::devices::resting::{first_nonzero_frame, is_block_silent};
pub(crate) use self::effects::table::RETIREMENT_QUEUE_CAPACITY;
pub(crate) use self::telemetry::{
    graph_progress_channel, meter_channel, transport_position_channel,
    PEAK_HOLD_RELEASES_PER_SECOND,
};
