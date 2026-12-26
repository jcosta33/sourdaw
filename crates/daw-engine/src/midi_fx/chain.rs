use super::event_buffer::MidiEventBuffer;
use crate::midi::diagnostics::ActiveMidiRtDiagnostics;
use crate::plugin_slot::TransportState;

/// A parameter of a user-placeable MIDI FX, addressed without a name for the
/// reason given on [`crate::timeline::AutomationTarget`]: a command carrying a
/// `String` would have its allocation freed on the audio thread when the
/// command is consumed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MidiFxParam {
    RateBeats,
    ArpMode,
    OctaveRange,
    MinVelocity,
    MaxVelocity,
    VelocityScale,
    VelocityOffset,
}

impl MidiFxParam {
    /// The `SetMidiFxParam` name this parameter corresponds to, so the named
    /// and the addressed paths cannot drift into meaning different things.
    pub const fn name(self) -> &'static str {
        match self {
            Self::RateBeats => "rate",
            Self::ArpMode => "mode",
            Self::OctaveRange => "octaves",
            Self::MinVelocity => "min",
            Self::MaxVelocity => "max",
            Self::VelocityScale => "scale",
            Self::VelocityOffset => "offset",
        }
    }

    /// Resolve a `SetMidiFxParam` name onto its address — the inverse of
    /// [`Self::name`]. `None` refuses the name control-side: an unknown name
    /// cannot cross the ring as a fixed-size address, so it is never ignored
    /// on the audio thread after the fact.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "rate" => Some(Self::RateBeats),
            "mode" => Some(Self::ArpMode),
            "octaves" => Some(Self::OctaveRange),
            "min" => Some(Self::MinVelocity),
            "max" => Some(Self::MaxVelocity),
            "scale" => Some(Self::VelocityScale),
            "offset" => Some(Self::VelocityOffset),
            _ => None,
        }
    }
}

/// The fixed capacity of one effect's user MIDI FX chain.
///
/// No product surface enumerates a per-chain ceiling for the native engine —
/// the command has no production sender yet — so the engine states the limit
/// itself, exactly as [`crate::scheduler::HOSTED_PLUGIN_RESERVE`] does for
/// hosted plugins: four slots hold every placeable kind at once plus a
/// duplicate for layering, and the ceiling is public so a control-side caller
/// can hold the session below it where a refusal can reach the user. The
/// chain is inline in every effect entry, so the ceiling is also a memory
/// commitment made once at scheduler construction, not a growth path.
pub const MIDI_FX_CHAIN_CAPACITY: usize = 4;

/// One effect's user MIDI FX chain: a fixed table of slots, each holding an
/// instance a control-side sender built and carried across the command ring.
///
/// The slots are inline in the effect entry rather than a `Vec`, because the
/// effect entry itself is constructed on the audio callback: a vector field
/// could reserve its backing store only by allocating inside the deadline,
/// which is the traffic this table exists to remove. A full chain refuses the
/// carried instance and hands it back over the retirement ring (ADR 0020).
pub struct MidiFxChain {
    slots: [Option<Box<dyn MidiFx>>; MIDI_FX_CHAIN_CAPACITY],
}

impl MidiFxChain {
    pub fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| None),
        }
    }

    /// Install into the first free slot, returning the slot it took. `Err`
    /// hands the instance back untouched: the chain is full, and it may
    /// neither grow nor drop the instance on the audio thread (ADR 0020) —
    /// the caller retires what it carries.
    pub fn try_install(&mut self, fx: Box<dyn MidiFx>) -> Result<usize, Box<dyn MidiFx>> {
        let Some(slot) = self.slots.iter().position(Option::is_none) else {
            return Err(fx);
        };
        self.slots[slot] = Some(fx);
        Ok(slot)
    }

    /// Take the instance at `slot` out of the chain, for retirement off the
    /// callback thread. A held slot frees nothing here; an empty one is `None`.
    pub fn take(&mut self, slot: usize) -> Option<Box<dyn MidiFx>> {
        self.slots.get_mut(slot).and_then(Option::take)
    }

    pub fn get_mut(&mut self, slot: usize) -> Option<&mut dyn MidiFx> {
        match self.slots.get_mut(slot) {
            Some(Some(fx)) => Some(fx.as_mut()),
            _ => None,
        }
    }

    pub fn len(&self) -> usize {
        self.slots.iter().filter(|slot| slot.is_some()).count()
    }

    pub fn is_empty(&self) -> bool {
        self.slots.iter().all(Option::is_none)
    }

    /// Iterate the held instances in slot order. Slot order is the processing
    /// order of the chain, so it is load-bearing here.
    pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut Box<dyn MidiFx>> {
        self.slots.iter_mut().flatten()
    }
}

impl Default for MidiFxChain {
    fn default() -> Self {
        Self::new()
    }
}

pub trait MidiFx: Send {
    /// Process MIDI events. This can add, remove, or modify events.
    /// Returns the modified list of MIDI events to be passed to the next stage.
    fn process_midi(
        &mut self,
        events: &mut MidiEventBuffer,
        transport: &TransportState,
        sample_rate: f32,
        num_samples: usize,
    );

    /// Internal scheduler hook for effects that publish bounded RT diagnostics.
    fn process_midi_with_diagnostics(
        &mut self,
        events: &mut MidiEventBuffer,
        transport: &TransportState,
        sample_rate: f32,
        num_samples: usize,
        _diagnostics: &mut ActiveMidiRtDiagnostics,
    ) {
        self.process_midi(events, transport, sample_rate, num_samples);
    }

    /// Set a parameter by its fixed address and value. An address this effect
    /// does not own is ignored: the addresser resolved the name control-side
    /// ([`MidiFxParam::from_name`]), so an unmatched variant here is a
    /// mismatched target, not an unmapped name.
    fn set_param(&mut self, param: MidiFxParam, value: f32);

    /// Reset internal state (e.g. arpeggiator step counter).
    fn reset(&mut self);
}

pub struct VelocityScaler {
    pub min: u8,
    pub max: u8,
    pub scale: f32,
    pub offset: i16,
}

impl Default for VelocityScaler {
    fn default() -> Self {
        Self {
            min: 0,
            max: 127,
            scale: 1.0,
            offset: 0,
        }
    }
}

impl MidiFx for VelocityScaler {
    fn process_midi(
        &mut self,
        events: &mut MidiEventBuffer,
        _transport: &TransportState,
        _sample_rate: f32,
        _num_samples: usize,
    ) {
        events.edit_each(|event| {
            if event.is_note_on {
                let mut vel = (event.velocity as f32 * self.scale) as i16 + self.offset;
                vel = vel.clamp(self.min as i16, self.max as i16);
                event.velocity = vel as u8;
            }
        });
    }

    fn set_param(&mut self, param: MidiFxParam, value: f32) {
        // min/max are independently settable but must stay ordered: `process_midi`
        // calls `i16::clamp(min, max)` every note-on, and that panics on the
        // audio thread the moment min > max. Restoring the invariant here,
        // rather than at the call site, keeps every caller safe by construction.
        match param {
            MidiFxParam::MinVelocity => {
                self.min = value.clamp(0.0, 127.0) as u8;
                if self.min > self.max {
                    self.max = self.min;
                }
            }
            MidiFxParam::MaxVelocity => {
                self.max = value.clamp(0.0, 127.0) as u8;
                if self.max < self.min {
                    self.min = self.max;
                }
            }
            MidiFxParam::VelocityScale => self.scale = value,
            MidiFxParam::VelocityOffset => self.offset = value as i16,
            _ => {}
        }
    }

    fn reset(&mut self) {}
}
