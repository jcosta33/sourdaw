//! The scheduler-facing MIDI effect kinds and their control-thread constructors.

use crate::midi_fx::Arpeggiator;
use crate::midi_fx::MidiFx;
use crate::midi_fx::VelocityScaler;

pub enum MidiFxKind {
    Arpeggiator,
    VelocityScaler,
}

impl MidiFxKind {
    /// Build the MIDI FX instance this kind names, on the control thread —
    /// the constructor side of the [`GraphCommand::AddMidiFx`] contract: the
    /// audio thread installs the carried instance into a reserved slot or
    /// retires it, and never constructs or frees one (ADR 0020).
    pub fn build(self) -> Box<dyn MidiFx> {
        match self {
            Self::Arpeggiator => Box::new(Arpeggiator::default()),
            Self::VelocityScaler => Box::new(VelocityScaler::default()),
        }
    }
}
