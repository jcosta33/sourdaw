use super::types::{ClapDescriptorMetadata, ScannedDescriptor};
use sha2::{Digest, Sha256};
use std::path::Path;

impl ClapDescriptorMetadata {
    /// The CLAP extractor's half of the seam: CLAP descriptor facts rendered in
    /// the scan's own vocabulary.
    pub fn into_scanned_descriptor(self) -> ScannedDescriptor {
        let name = if self.name.is_empty() {
            None
        } else {
            Some(self.name)
        };
        ScannedDescriptor {
            format: PluginFormat::Clap.wire_name().to_string(),
            name,
            category: category_from_clap_features(&self.features),
            vendor: self.vendor,
            descriptor_id: self.id,
            version: self.version,
            parameters: self.parameters,
            parameter_metadata_reason: self.parameter_metadata_reason,
            capabilities: self.capabilities,
        }
    }
}

/// Map a CLAP feature list onto the category string the UI routes on.
///
/// Routing is the reason this exists: the plugin browser sends anything
/// categorised `instrument` down a different path from an effect, so reporting
/// every plugin as an effect puts instruments in the wrong place.
///
/// `instrument` wins over any co-listed effect feature, because a plugin that
/// both synthesises and processes is an instrument as far as routing goes. The
/// synthesizer/sampler/drum sub-features are accepted on their own: the spec
/// lists `instrument` as the primary category, but plugins in the wild ship the
/// sub-feature alone. Anything unrecognised stays `effect`, which is the answer
/// the previous hardcode gave, so no existing behaviour changes.
pub fn category_from_clap_features(features: &[String]) -> String {
    let has = |needle: &str| features.iter().any(|feature| feature == needle);

    if has("instrument")
        || has("synthesizer")
        || has("sampler")
        || has("drum")
        || has("drum-machine")
    {
        return "instrument".to_string();
    }
    if has("note-effect") || has("note-detector") {
        return "note-effect".to_string();
    }
    if has("analyzer") {
        return "analyzer".to_string();
    }
    "effect".to_string()
}

// ── Helpers ─────────────────────────────────────────────────────────────

/// The sixteen hex digits of a SHA-256 digest's first eight bytes, read
/// big-endian.
pub(super) fn hex_id_from_digest(digest: [u8; 32]) -> String {
    let [b0, b1, b2, b3, b4, b5, b6, b7, ..] = digest;
    format!(
        "{:016x}",
        u64::from_be_bytes([b0, b1, b2, b3, b4, b5, b6, b7])
    )
}

/// Compute a stable, version-independent ID for a plugin path.
/// Uses the first 8 bytes of SHA-256 of the canonical path string.
/// Safe to persist in project files — deterministic across Rust versions and builds.
pub fn stable_id(path: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    hex_id_from_digest(hasher.finalize().into())
}

/// Why Sourdaw will not load a plugin of a format it recognises.
///
/// Each one names the format and the actual reason, because "unsupported" sends
/// a user looking for a setting to turn on. The reasons themselves are decided
/// in `.agents/decisions/0031-native-plugin-format-strategy.md`; this is the
/// single place they are worded, so the scanner and `load_plugin` cannot drift
/// into telling a user two different stories about the same file.
pub const VST2_REFUSAL: &str = "VST2 plugins are not loaded and never will be: Steinberg stopped issuing the VST2 licence agreement in October 2018, so no host written since can ship VST2 support. Use the CLAP or VST3 build of this plugin if its vendor offers one.";
pub const AUDIO_UNIT_REFUSAL: &str = "Audio Unit plugins are not loaded: Audio Units are macOS-only, and Sourdaw hosts the cross-platform formats instead. Use the CLAP or VST3 build of this plugin if its vendor offers one.";

/// A plugin format Sourdaw recognises on disk.
///
/// Recognising a format is not the same as hosting it: what Sourdaw can *do*
/// with each one is [`PluginFormat::scan_support`], and that is the single
/// place the answer is decided. Nothing outside this file compares a format
/// string against a literal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PluginFormat {
    Clap,
    Vst3,
    Vst2,
    AudioUnit,
}

/// What the scan can do with a recognised format.
///
/// The registry entry, in the only shape the walk needs: either a descriptor
/// extractor exists for this format and the file is a candidate, or none does
/// and the user is owed the reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormatScanSupport {
    /// A descriptor extractor is registered. The walk collects the file.
    Extractor,
    /// No extractor is registered for this format. The walk reports this reason
    /// instead, once per format — see [`ScanResult::notices`].
    NoExtractor(&'static str),
}

impl PluginFormat {
    /// Every format `detect_format` can produce.
    ///
    /// Lets a caller drive a check over the whole registry rather than over the
    /// formats it happened to think of. `every_recognised_format_is_listed`
    /// matches exhaustively, so adding a variant without adding it here does
    /// not compile.
    pub const ALL: [Self; 4] = [Self::Clap, Self::Vst3, Self::Vst2, Self::AudioUnit];

    /// The wire name. Crosses the worker protocol, the registry file, and the
    /// scan DTO, so it is a contract: never rename an arm's string.
    pub fn wire_name(self) -> &'static str {
        match self {
            Self::Clap => "clap",
            Self::Vst3 => "vst3",
            Self::Vst2 => "vst2",
            Self::AudioUnit => "au",
        }
    }

    /// The format a wire name denotes, or `None` for a name Sourdaw does not
    /// recognise at all.
    pub fn from_wire_name(name: &str) -> Option<Self> {
        match name {
            "clap" => Some(Self::Clap),
            "vst3" => Some(Self::Vst3),
            "vst2" => Some(Self::Vst2),
            "au" => Some(Self::AudioUnit),
            _ => None,
        }
    }

    /// Whether the scan has a descriptor extractor for this format, and the
    /// reason to give the user when it has not.
    ///
    /// The reasons are decided in
    /// `.agents/decisions/0031-native-plugin-format-strategy.md` and worded in
    /// the constants above, so the scanner and `load_plugin` cannot drift into
    /// telling a user two different stories about the same file.
    pub fn scan_support(self) -> FormatScanSupport {
        match self {
            Self::Clap => FormatScanSupport::Extractor,
            Self::Vst3 => FormatScanSupport::Extractor,
            Self::Vst2 => FormatScanSupport::NoExtractor(VST2_REFUSAL),
            Self::AudioUnit => FormatScanSupport::NoExtractor(AUDIO_UNIT_REFUSAL),
        }
    }
}

/// The refusal for a recognised format Sourdaw does not load, or `None` for one
/// it does.
///
/// The wire-name view of [`PluginFormat::scan_support`], for callers holding a
/// persisted format string rather than the enum. An unrecognised name yields
/// `None` — the caller decides what an unknown format means, and `load_plugin`
/// says so by name.
pub fn unsupported_format_refusal(format: &str) -> Option<&'static str> {
    match PluginFormat::from_wire_name(format)?.scan_support() {
        FormatScanSupport::NoExtractor(refusal) => Some(refusal),
        FormatScanSupport::Extractor => None,
    }
}

/// Which plugin format a path's shape says it is.
///
/// The formats Sourdaw refuses are recognised here rather than ignored, so the
/// walk can say *why* it passed a file over. A user whose plugin folder is full
/// of VST3 bundles and who sees an empty plugin list has been told nothing.
pub(super) fn detect_format(path: &Path, is_dir: bool) -> Option<PluginFormat> {
    detect_format_on(path, is_dir, SINGLE_FILE_VST3_IS_A_MODULE)
}

/// Whether a regular file named `X.vst3` is a VST3 module on this platform.
///
/// Windows only. Before VST 3.6.10 a Windows plug-in was a single DLL named
/// `X.vst3`; the format has deprecated that shape in favour of the bundle, but
/// the SDK's own Windows host module still loads it ("old definition without
/// package") and vendors still install it. A `.vst3` was never a single file on
/// macOS or Linux, so there a regular file of that name is not a plugin.
const SINGLE_FILE_VST3_IS_A_MODULE: bool = cfg!(target_os = "windows");

/// [`detect_format`] with the platform's single-file rule passed in, so the
/// rule for every platform is exercised wherever the tests run.
pub(super) fn detect_format_on(
    path: &Path,
    is_dir: bool,
    single_file_vst3_is_a_module: bool,
) -> Option<PluginFormat> {
    // Bundle extensions compare ASCII-case-insensitively: Windows and default
    // macOS volumes are case-insensitive, and a vendor or user rename can
    // leave `Foo.VST3` on disk.
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match (ext.as_str(), is_dir) {
        ("vst3", true) => Some(PluginFormat::Vst3),
        ("vst3", false) if single_file_vst3_is_a_module => Some(PluginFormat::Vst3),
        ("clap", false) | ("clap", true) => Some(PluginFormat::Clap),
        ("component", true) => Some(PluginFormat::AudioUnit),
        // A `.vst` *directory*: the bundle shape VST2 ships in on macOS and
        // Linux, recognised so a bundle misplaced into an authorized root is
        // refused by name rather than passed over in silence.
        //
        // Windows VST2 ships as a bare `.dll`, and that extension is
        // deliberately not recognised here. A bare `.dll` says nothing about
        // what it is without loading it, and the walk meets far more of them
        // that are not plugins: the vendor support and runtime libraries inside
        // the Windows VST3 and CLAP default roots, and whatever a folder the
        // user granted in plugin settings happens to hold. Telling a user that
        // a vendor's runtime DLL is a VST2 plugin Sourdaw will never load is a
        // fabricated claim about a file that is not a plugin at all.
        ("vst", true) => Some(PluginFormat::Vst2),
        _ => None,
    }
}

pub(super) fn plugin_name_from_path(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Unknown".to_string())
}
