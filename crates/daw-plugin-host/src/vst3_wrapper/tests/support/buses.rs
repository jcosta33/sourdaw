//! Fake bus declarations, arrangements, activation, and observations.

use super::super::*;

// ── The plugin's bus declaration ────────────────────────────────────────

/// One audio bus the fake declares, and the arrangement it runs it at.
#[derive(Clone, Copy)]
pub(in crate::vst3_wrapper::tests) struct FakeBus {
    pub(in crate::vst3_wrapper::tests) arrangement: SpeakerArrangement,
    /// Override the raw width from `getBusInfo` independently of the arrangement.
    pub(in crate::vst3_wrapper::tests) reported_channels: Option<int32>,
    /// `BusInfo::busType` reported by `getBusInfo`.
    pub(in crate::vst3_wrapper::tests) bus_type: int32,
    /// `BusInfo::flags` reported by `getBusInfo`.
    pub(in crate::vst3_wrapper::tests) flags: uint32,
    /// Return code from `getBusInfo` for this bus (`kResultOk` normally).
    pub(in crate::vst3_wrapper::tests) describe_result: tresult,
    /// Return code from `getBusArrangement` for this bus (`kResultOk` normally).
    pub(in crate::vst3_wrapper::tests) arrangement_result: tresult,
    /// Current VST3 active state: `kMain` and `kDefaultActive` buses default
    /// active, plain `kAux` buses default inactive, and `activateBus` updates
    /// this bit when it returns `kResultOk`.
    pub(in crate::vst3_wrapper::tests) active: bool,
}

impl FakeBus {
    pub(in crate::vst3_wrapper::tests) fn main(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn aux(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kAux as int32,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: false,
        }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn default_active_aux(
        arrangement: SpeakerArrangement,
    ) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kAux as int32,
            flags: uint32::from_ne_bytes(BusFlags_::kDefaultActive.to_ne_bytes()),
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn undescribed(arrangement: SpeakerArrangement) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultFalse,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn undescribed_and_unarranged() -> Self {
        Self {
            arrangement: SpeakerArr::kStereo,
            reported_channels: None,
            bus_type: BusTypes_::kMain as int32,
            flags: 0,
            describe_result: kResultFalse,
            arrangement_result: kResultFalse,
            active: true,
        }
    }

    #[cfg(test)]
    pub(in crate::vst3_wrapper::tests) fn unknown_type(
        arrangement: SpeakerArrangement,
        bus_type: int32,
    ) -> Self {
        Self {
            arrangement,
            reported_channels: None,
            bus_type,
            flags: 0,
            describe_result: kResultOk,
            arrangement_result: kResultOk,
            active: true,
        }
    }

    pub(in crate::vst3_wrapper::tests) fn channels(self) -> int32 {
        self.arrangement.count_ones() as int32
    }
}

#[derive(Default)]
pub(in crate::vst3_wrapper::tests) struct FakeBuses {
    pub(in crate::vst3_wrapper::tests) inputs: Vec<FakeBus>,
    pub(in crate::vst3_wrapper::tests) outputs: Vec<FakeBus>,
}

impl FakeBuses {
    pub(in crate::vst3_wrapper::tests) fn of(&self, direction: int32) -> &[FakeBus] {
        if direction == BusDirections_::kInput as int32 {
            &self.inputs
        } else {
            &self.outputs
        }
    }

    pub(in crate::vst3_wrapper::tests) fn of_mut(&mut self, direction: int32) -> &mut [FakeBus] {
        if direction == BusDirections_::kInput as int32 {
            &mut self.inputs
        } else {
            &mut self.outputs
        }
    }
}

/// One bus of a `ProcessData`, exactly as the plugin was handed it.
///
/// This is what a real plugin reads before it touches a sample, and it is the
/// only place a host's bus mistake is visible.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::vst3_wrapper::tests) struct ObservedBus {
    pub(in crate::vst3_wrapper::tests) channels: int32,
    pub(in crate::vst3_wrapper::tests) silence_flags: u64,
    pub(in crate::vst3_wrapper::tests) nonnull_slots: Option<usize>,
}

/// A bus the host mapped its own scratch onto.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn fed(channels: int32) -> ObservedBus {
    ObservedBus {
        channels,
        silence_flags: 0,
        nonnull_slots: Some(channels as usize),
    }
}

/// A bus the host declared and has no signal for.
#[cfg(test)]
pub(in crate::vst3_wrapper::tests) fn unfed(channels: int32) -> ObservedBus {
    ObservedBus {
        channels,
        silence_flags: silent_channel_flags(channels as usize),
        nonnull_slots: (channels > 0).then_some(0),
    }
}
