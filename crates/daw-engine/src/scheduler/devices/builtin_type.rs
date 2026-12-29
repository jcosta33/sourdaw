//! The built-in effect kinds and their wire-name and capability laws.

use crate::stock_modulation::StockModulationKind;

/// A built-in effect the graph can register, addressed without a name for the
/// reason given on [`crate::timeline::AutomationTarget`]: a command carrying a
/// `String` type name would have its allocation freed on the audio thread when
/// the command is consumed.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BuiltinEffectType {
    Knead,
    Fermenter,
    GrandBoule,
    Gluten,
    Crust,
    Grinder,
    Bacteria,
    Proof,
    DutchOven,
    Toaster,
    Levain,
    Scoring,
    TransientShaper,
    StockEq,
    StockFilter,
    StockGain,
    StockDelay,
    StockBitcrusher,
    StockModulation(StockModulationKind),
}

impl BuiltinEffectType {
    /// The wire name this type is addressed by. Its inverse is
    /// [`Self::from_name`], so the named and the addressed paths cannot drift
    /// into meaning different things.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Knead => "knead",
            Self::Fermenter => "fermenter",
            Self::GrandBoule => "grand-boule",
            Self::Gluten => "gluten",
            Self::Crust => "crust",
            Self::Grinder => "grinder",
            Self::Bacteria => "bacteria",
            Self::Proof => "proof",
            Self::DutchOven => "dutch-oven",
            Self::Toaster => "toaster",
            Self::Levain => "levain",
            Self::Scoring => "native-scoring",
            Self::TransientShaper => "transient-shaper",
            Self::StockEq => "builtin-eq",
            Self::StockFilter => "builtin-filter",
            Self::StockGain => "builtin-gain",
            Self::StockDelay => "builtin-delay",
            Self::StockBitcrusher => "builtin-bitcrusher",
            Self::StockModulation(StockModulationKind::Tremolo) => "builtin-tremolo",
            Self::StockModulation(StockModulationKind::AutoPan) => "builtin-autopan",
        }
    }

    /// Resolve a wire name onto its address. `None` refuses the name
    /// control-side: the scheduler has no built-in under that name, and an
    /// unknown name cannot cross the ring as a fixed-size address.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "knead" => Some(Self::Knead),
            "fermenter" => Some(Self::Fermenter),
            "grand-boule" => Some(Self::GrandBoule),
            "gluten" => Some(Self::Gluten),
            "crust" => Some(Self::Crust),
            "grinder" => Some(Self::Grinder),
            "bacteria" => Some(Self::Bacteria),
            "proof" => Some(Self::Proof),
            "dutch-oven" => Some(Self::DutchOven),
            "toaster" => Some(Self::Toaster),
            "levain" => Some(Self::Levain),
            "native-scoring" => Some(Self::Scoring),
            "transient-shaper" => Some(Self::TransientShaper),
            "builtin-eq" => Some(Self::StockEq),
            "builtin-filter" => Some(Self::StockFilter),
            "builtin-gain" => Some(Self::StockGain),
            "builtin-delay" => Some(Self::StockDelay),
            "builtin-bitcrusher" => Some(Self::StockBitcrusher),
            "builtin-tremolo" => Some(Self::StockModulation(StockModulationKind::Tremolo)),
            "builtin-autopan" => Some(Self::StockModulation(StockModulationKind::AutoPan)),
            _ => None,
        }
    }

    /// Whether this built-in turns notes into audio, and so is a body a note
    /// store belongs on.
    ///
    /// The enum is the registry for it, so every route that registers a
    /// built-in — the engine handle's own, and the graph mapper's — decides
    /// the store from the type alone and cannot disagree with the other about
    /// what an instrument is.
    pub const fn sounds_notes(self) -> bool {
        match self {
            Self::Knead => false,
            Self::Fermenter => true,
            Self::GrandBoule => true,
            Self::Gluten => false,
            Self::Crust => false,
            Self::Grinder => false,
            // A creative multi-effect processes what it is handed; it sounds
            // nothing of its own.
            Self::Bacteria => false,
            // A mastering chain is the last insert over a finished mix; it
            // sounds nothing of its own either.
            Self::Proof => false,
            // A reverb sounds the room around whatever it is handed; the
            // programme is the caller's.
            Self::DutchOven => false,
            // A drum machine sounds its own pads: what reaches it is a note,
            // what leaves it is the kit, and it processes no input at all.
            Self::Toaster => true,
            // A sampler sounds the bank it was loaded with: what reaches it is
            // a note, what leaves it is the recording, and it processes no
            // input of its own either.
            Self::Levain => true,
            // A tuner listens. It hands the block on unchanged and turns the
            // pitch it heard into a reading, so it sounds nothing of its own.
            Self::Scoring => false,
            Self::TransientShaper => false,
            Self::StockEq => false,
            Self::StockFilter => false,
            Self::StockGain => false,
            Self::StockDelay | Self::StockBitcrusher => false,
            Self::StockModulation(_) => false,
        }
    }

    /// Whether this built-in accepts stored clip controllers delivered via
    /// `ScheduleMidiNotes` or `ChaseMidi`.
    pub const fn takes_stored_controllers(self) -> bool {
        match self {
            Self::GrandBoule | Self::Levain => true,
            Self::Knead
            | Self::Fermenter
            | Self::Gluten
            | Self::Crust
            | Self::Grinder
            | Self::Bacteria
            | Self::Proof
            | Self::DutchOven
            | Self::Toaster
            | Self::Scoring
            | Self::TransientShaper
            | Self::StockEq
            | Self::StockFilter
            | Self::StockGain
            | Self::StockDelay
            | Self::StockBitcrusher
            | Self::StockModulation(_) => false,
        }
    }
}
