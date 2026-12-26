//! A VST3 plugin's MIDI controller assignments, and what a channel message is
//! to it.
//!
//! VST3 has no input event for a control change, a pitch bend or channel
//! pressure. A plugin that wants them names, through its controller's
//! `IMidiMapping`, the parameter each one drives, and the host delivers the
//! message as a change of that parameter at the message's sample offset — the
//! route every VST3 host takes, and the only one the format defines. A message
//! the plugin maps to no parameter is one it has declined.
//!
//! `IMidiMapping` belongs to the edit controller, which VST3 binds to the
//! host's main thread, so the table is read on the control path — at
//! construction, on a component reload, and after `kMidiCCAssignmentChanged`
//! or `kParamTitlesChanged` — and the audio thread only indexes it.

use crate::traits::{HostMidiEvent, HostMidiMessage};
use vst3::ComPtr;
use vst3::Steinberg::kResultTrue;
use vst3::Steinberg::Vst::{
    ControllerNumbers_, CtrlNumber, IEditController, IMidiMapping, IMidiMappingTrait, ParamID,
    ParamValue,
};

/// MIDI channels one event bus carries.
const MIDI_CHANNELS: usize = 16;
/// The controller numbers VST3 assigns: the 128 MIDI controllers, then
/// `kAfterTouch` (128) and `kPitchBend` (129).
const CONTROLLER_NUMBERS: usize = ControllerNumbers_::kPitchBend as usize + 1;
/// The event bus whose assignments the host reads: the one bus it feeds.
const EVENT_BUS: i32 = 0;
/// Full scale of a 7-bit controller value.
const SEVEN_BIT_MAX: f64 = 127.0;
/// Full scale of a 14-bit pitch-bend value.
const FOURTEEN_BIT_MAX: f64 = 16383.0;
/// The 14-bit pitch-bend value that bends nothing.
const BEND_CENTRE: f64 = 8192.0;

/// Which parameter each (channel, controller number) drives, if any.
pub(crate) struct MidiControllerAssignments {
    /// `MIDI_CHANNELS * CONTROLLER_NUMBERS` slots, channel-major.
    parameters: Box<[Option<ParamID>]>,
}

impl MidiControllerAssignments {
    /// The table of a plugin that maps nothing: every channel message reaches
    /// no parameter.
    pub(crate) fn none() -> Self {
        Self {
            parameters: vec![None; MIDI_CHANNELS * CONTROLLER_NUMBERS].into_boxed_slice(),
        }
    }

    /// Ask the plugin's controller for every assignment. Control path only,
    /// on the thread VST3 binds the controller to.
    pub(crate) fn read(controller: &ComPtr<IEditController>) -> Self {
        let mut table = Self::none();
        let Some(mapping) = controller.cast::<IMidiMapping>() else {
            return table;
        };
        for channel in 0..MIDI_CHANNELS {
            for number in 0..CONTROLLER_NUMBERS {
                let mut id: ParamID = 0;
                // SAFETY: a live controller's own `IMidiMapping`, on the
                // control path; `id` is a local out-parameter.
                let answer = unsafe {
                    mapping.getMidiControllerAssignment(
                        EVENT_BUS,
                        channel as i16,
                        number as CtrlNumber,
                        &mut id,
                    )
                };
                if answer == kResultTrue {
                    table.parameters[channel * CONTROLLER_NUMBERS + number] = Some(id);
                }
            }
        }
        table
    }

    /// The parameter change one channel message is to this plugin, as
    /// `(parameter, normalised value)`, or `None` for a key, a message on no
    /// MIDI channel, or one the plugin maps to nothing. **RT-safe.**
    ///
    /// A 7-bit value is normalised over 127; a bend by [`normalised_bend`].
    pub(crate) fn parameter_change(&self, event: &HostMidiEvent) -> Option<(ParamID, ParamValue)> {
        let (number, value) = match event.message {
            HostMidiMessage::Note => return None,
            HostMidiMessage::ControlChange { controller, value } => {
                (usize::from(controller), f64::from(value) / SEVEN_BIT_MAX)
            }
            HostMidiMessage::PitchBend { value } => (
                ControllerNumbers_::kPitchBend as usize,
                normalised_bend(value),
            ),
            HostMidiMessage::ChannelPressure { value } => (
                ControllerNumbers_::kAfterTouch as usize,
                f64::from(value) / SEVEN_BIT_MAX,
            ),
        };
        let channel = usize::try_from(event.channel).ok()?;
        if channel >= MIDI_CHANNELS || number >= CONTROLLER_NUMBERS {
            return None;
        }
        let parameter = self.parameters[channel * CONTROLLER_NUMBERS + number]?;
        Some((parameter, value.clamp(0.0, 1.0)))
    }
}

/// A 14-bit bend as a normalised parameter value, centre exactly one half.
///
/// A VST3 instrument reads its bend parameter about 0.5 — Steinberg's own
/// examples take `(value - 0.5) * 2` as the bend — so the centre 8192 must
/// land on 0.5 and not a hair past it, or every unbent note sounds detuned.
/// The 14-bit range is not symmetric about 8192 (8192 steps down, 8191 up),
/// so each half is scaled on its own: 0 is 0, 8192 is 0.5, 16383 is 1.
fn normalised_bend(value: u16) -> ParamValue {
    let value = f64::from(value).min(FOURTEEN_BIT_MAX);
    if value <= BEND_CENTRE {
        return value / (2.0 * BEND_CENTRE);
    }
    0.5 + (value - BEND_CENTRE) / (2.0 * (FOURTEEN_BIT_MAX - BEND_CENTRE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bend_normalises_with_its_centre_on_one_half_and_both_ends_exact() {
        assert_eq!(normalised_bend(0), 0.0);
        assert_eq!(normalised_bend(8192), 0.5);
        assert_eq!(normalised_bend(16383), 1.0);
        assert!(normalised_bend(4096) < 0.5 && normalised_bend(12288) > 0.5);
    }
}
