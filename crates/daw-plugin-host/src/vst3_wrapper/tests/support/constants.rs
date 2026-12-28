//! Test-only plugin, parameter, and bus fixture constants.

use super::super::*;

pub(in crate::vst3_wrapper::tests) const COMBINED_CID: TUID =
    uid(0x11111111, 0x22222222, 0x33333333, 0x44444444);
pub(in crate::vst3_wrapper::tests) const SPLIT_COMPONENT_CID: TUID =
    uid(0xAAAAAAAA, 0xBBBBBBBB, 0xCCCCCCCC, 0xDDDDDDDD);
pub(in crate::vst3_wrapper::tests) const SPLIT_CONTROLLER_CID: TUID =
    uid(0xAAAAAAAA, 0xBBBBBBBB, 0xCCCCCCCC, 0xEEEEEEEE);
/// A second combined class, differing from `COMBINED_CID` only in what its
/// factory row says it is: an instrument rather than an effect.
pub(in crate::vst3_wrapper::tests) const INSTRUMENT_CID: TUID =
    uid(0x11111111, 0x22222222, 0x33333333, 0x55555555);
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) const UNKNOWN_CID: TUID =
    uid(0x00000000, 0x00000000, 0x00000000, 0x0000BEEF);
/// A component with no edit controller, neither its own nor a named class.
pub(in crate::vst3_wrapper::tests) const PROCESSOR_ONLY_CID: TUID =
    uid(0x11111111, 0x22222222, 0x33333333, 0x66666666);

pub(in crate::vst3_wrapper::tests) const GAIN_PARAM: ParamID = 0;
pub(in crate::vst3_wrapper::tests) const HIDDEN_PARAM: ParamID = 1;
pub(in crate::vst3_wrapper::tests) const METER_PARAM: ParamID = 2;

/// A six-channel speaker bitmask, for a plugin that ships wider than the host
/// carries. Any six bits will do: the host reads the speaker count out of an
/// arrangement and nothing else.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) const SIX_CHANNELS: SpeakerArrangement = 0b111111;

/// Bus observations reserved per direction, so recording one costs no
/// allocation inside `process`.
pub(in crate::vst3_wrapper::tests) const OBSERVED_BUS_CAPACITY: usize = 64;

/// A process mode no host ever stated.
pub(in crate::vst3_wrapper::tests) const MODE_NEVER_STATED: int32 = -1;
