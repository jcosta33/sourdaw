use serde::{Deserialize, Serialize};

pub const PARAMETER_METADATA_UNAVAILABLE_REASON: &str =
    "The scanner could not safely complete external parameter inspection.";

/// Why a plugin's reported port counts and editor support are unqueried
/// defaults rather than facts the scanner read from the plugin.
///
/// Recorded whenever the bounded worker did not inspect a live instance at all
/// — it failed, it ran out of the scan's deadline, or the caller only needed the
/// descriptor. Zeros with this reason attached are a stated absence of
/// knowledge; zeros without it would be a claim.
pub const CAPABILITY_METADATA_UNAVAILABLE_REASON: &str =
    "The scanner did not inspect this plugin's capability extensions, so its port counts and editor support are unqueried defaults.";

/// Why a plugin the scanner *did* inspect still reports no audio ports.
///
/// `clap.audio-ports` is the only way a CLAP plugin declares audio ports, so a
/// plugin that does not implement it has none — a note effect, for instance.
/// Zero is the truthful answer here, and this says why it is an answer rather
/// than a gap.
///
/// It qualifies the port counts alone. An instance was inspected to learn this,
/// so `has_custom_ui` alongside it is that instance's own answer about
/// `clap.gui` — a queried fact, not a default.
pub const AUDIO_PORTS_EXTENSION_ABSENT_REASON: &str =
    "This plugin does not implement clap.audio-ports, so it declares no audio ports.";

/// Why a plugin the scanner *did* inspect still reports no editor.
///
/// The bounded worker asks a plugin only what it can ask without a window.
/// Where a format's sole editor query is itself an editor call — one that must
/// run on the shell's UI thread against a real window host — the worker has
/// neither, and the runtime host asks the plugin when it loads instead. The
/// default beside this reason is "not asked", and a caller that reads it as "no
/// editor" hides an editor the host can open.
///
/// It qualifies editor support alone. The port counts beside it are the
/// inspected instance's own answers.
pub const EDITOR_SUPPORT_UNQUERIED_REASON: &str =
    "The scanner did not ask this plugin whether it offers an editor; the host asks the plugin itself when it loads.";

/// Metadata extracted from a single plugin bundle on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScannedPlugin {
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub format: String,
    pub category: String,
    pub path: String,
    pub version: String,
    /// The identity the plugin's own descriptor claims — stable across installs
    /// and versions, unlike `id`, which is a hash of the current file path. Each
    /// format has one: CLAP's reverse-DNS plugin id, VST3's class CID. Empty
    /// when the scan of this file yielded no usable descriptor.
    pub descriptor_id: String,
    /// Total audio channels across the plugin's input ports, as the plugin's own
    /// `clap.audio-ports` extension declared them during the scan. Zero when the
    /// scanner could not ask or the plugin declares no input ports;
    /// `capability_metadata_reason` says which.
    pub num_inputs: u32,
    /// Total audio channels across the plugin's output ports. Same provenance
    /// and same caveat as `num_inputs`.
    pub num_outputs: u32,
    pub num_parameters: u32,
    /// Whether the inspected instance answered that it offers its own editor.
    /// False is an answer only when no `capability_metadata_reason` covering
    /// this field is present; with one it means "not asked", not "no editor".
    pub has_custom_ui: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// Present when any of `num_inputs`, `num_outputs`, or `has_custom_ui` is a
    /// default rather than a queried fact. Absent means every one of them is a
    /// queried fact.
    ///
    /// The reason says which fields it covers, and it is not always all three.
    /// [`CAPABILITY_METADATA_UNAVAILABLE_REASON`] covers all of them: no
    /// inspection ran. [`AUDIO_PORTS_EXTENSION_ABSENT_REASON`] covers the two
    /// port counts only — an instance was inspected and `has_custom_ui` is that
    /// instance's answer, a queried fact standing beside two defaults.
    /// [`EDITOR_SUPPORT_UNQUERIED_REASON`] is its mirror: the port counts are
    /// the instance's answers and `has_custom_ui` is the default. Read the
    /// reason, not just its presence, before calling a field unmeasured.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capability_metadata_reason: Option<String>,
}

/// Audio channel counts a plugin declared through `clap.audio-ports`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ScannedAudioChannelCounts {
    pub inputs: u32,
    pub outputs: u32,
}

/// What one live-but-unactivated CLAP instance told the bounded scan worker
/// about itself.
///
/// One instance answers all of it. The worker already created, initialized and
/// destroyed an instance to read the parameter contract; asking the same
/// instance for its audio ports and its editor extension adds no process, no
/// activation, and no second load — and crash isolation already covers a plugin
/// that misbehaves while being asked.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct ScannedInstance {
    pub parameters: Vec<ScannedParameterDescriptor>,
    pub capabilities: ScannedInstanceCapabilities,
}

/// The capability facts a scanned instance reported.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
pub struct ScannedInstanceCapabilities {
    /// `None` when the plugin does not implement `clap.audio-ports`. Not the
    /// same as `Some(zero, zero)`, which is a plugin that implements the
    /// extension and declares no ports through it.
    pub audio_channels: Option<ScannedAudioChannelCounts>,
    /// `Some(answer)` when the inspected instance answered the editor
    /// question. For CLAP that question is whether `clap.gui` is present, and
    /// absence is itself an answer: a plugin without that extension has no
    /// plugin-provided editor.
    ///
    /// `None` when the scanner did not ask. VST3's only editor query is
    /// `createView`, an editor call that must run on the shell's UI thread
    /// against a real window host, and the bounded worker has neither; the
    /// runtime host asks at load instead. `None` is what keeps that silence
    /// distinguishable from a `Some(false)`, so it may never be filled in with
    /// a placeholder.
    pub has_custom_ui: Option<bool>,
}

/// A bounded, scan-time CLAP parameter contract. Values are descriptor facts only:
/// units, step sizes, and enum choices are not part of `clap_param_info` and stay
/// unavailable to consumers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScannedParameterDescriptor {
    pub id: u32,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    pub min_value: f64,
    pub max_value: f64,
    pub default_value: f64,
    pub is_automatable: bool,
    pub is_modulatable: bool,
    pub is_stepped: bool,
    pub is_enum: bool,
}

/// What a CLAP plugin's own descriptor says about it.
///
/// Read once per plugin during the scan. Everything here is free — the
/// descriptor is already in hand — which is the point: it used to be read,
/// partly used, and thrown away, and then read a second time by the caller that
/// wanted the id.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClapDescriptorMetadata {
    /// The plugin's own display name, as its descriptor declares it. The name
    /// a bundle's plugins are told apart by in the browser — a file stem names
    /// the bundle, not the plugin.
    pub name: String,
    pub vendor: String,
    pub id: String,
    pub version: String,
    pub features: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// What the instance-inspection worker read from the plugin's capability
    /// extensions, or `None` when that inspection did not run. `None` is what
    /// makes an unqueried default distinguishable from a queried zero, so it may
    /// never be filled in with a placeholder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ScannedInstanceCapabilities>,
}

/// One plugin's descriptor facts, in the vocabulary the scan speaks rather than
/// any one format's.
///
/// This is what a per-format extractor produces and what [`scanned_plugin`]
/// consumes, so adding a format adds an extractor and nothing else: the walk,
/// the worker protocol, the registry and the DTO are already written in these
/// terms. CLAP is the only extractor today — see
/// [`ClapDescriptorMetadata::into_scanned_descriptor`].
///
/// It crosses the scan worker's process boundary, so it is the wire type too.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScannedDescriptor {
    /// The format whose extractor produced this. Carried rather than inferred:
    /// the wire name a scan publishes must be the one the extractor that read
    /// the file claims, not one the consumer guessed from an extension.
    pub format: String,
    /// The plugin's own display name, when the format's descriptor carries one
    /// worth showing. `None` falls back to the file stem — which is the right
    /// name for a format that does not declare one, and the wrong one for the
    /// second plugin in a multi-plugin bundle.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub vendor: String,
    /// Move-survivable identity from the plugin's own descriptor — CLAP's
    /// reverse-DNS id, VST3's class CID. Empty when the format has no such id or
    /// the descriptor did not carry one.
    pub descriptor_id: String,
    pub version: String,
    /// The category string the plugin browser routes on. Derived by the
    /// extractor, because only it knows how its format declares this.
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<Vec<ScannedParameterDescriptor>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_metadata_reason: Option<String>,
    /// What the instance-inspection worker read from the plugin's capability
    /// extensions, or `None` when that inspection did not run. `None` is what
    /// makes an unqueried default distinguishable from a queried zero, so it may
    /// never be filled in with a placeholder.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ScannedInstanceCapabilities>,
}

/// Aggregate result from scanning one or more directories.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanResult {
    pub plugins: Vec<ScannedPlugin>,
    /// What went wrong: a root that could not be read, a candidate the worker
    /// failed on, a safety limit hit. A non-empty list is a scan the user has a
    /// problem with, and every consumer renders it as one.
    pub errors: Vec<String>,
    /// What the scan wants the user to know about a healthy run.
    ///
    /// Format refusals live here and not in `errors`. Sourdaw scans the roots
    /// of every format it recognises, so a user who owns a single plugin in a
    /// refused format gets that refusal on every scan — as an error it would
    /// make a completely successful scan render red forever and permanently
    /// withhold the success badge, which teaches the user to ignore the channel
    /// that reports real failures.
    pub notices: Vec<String>,
    pub scan_duration_ms: u64,
    /// Binaries the scan will not spawn a helper for again until an explicit
    /// retry names them (see `retry_quarantined` on the scan command).
    ///
    /// A candidate lands here when its scan helper exited unsuccessfully or
    /// ran past its bound — process-level evidence the binary itself is
    /// unsafe to keep re-running, not a data-level refusal such as a
    /// malformed response. The record persists in the registry document, so a
    /// quarantined binary is named on every scan response, not just the one
    /// that caught the crash (#2911).
    pub quarantined: Vec<QuarantinedPlugin>,
    /// Whether the walk reached every candidate under every authorized root.
    ///
    /// `false` narrows what the rest of this result claims: `plugins` is then
    /// the plugins under `scanned_paths` and says nothing about the roots the
    /// walk never got to.
    pub complete: bool,
    /// The candidate paths this walk reached, whether or not each yielded a
    /// plugin.
    ///
    /// The result is authoritative for exactly these paths, which is the rule
    /// the registry applies to its own rows on an incomplete walk: a row under
    /// a path the walk never reached survives. A caller holding an older list
    /// needs the same rule, and cannot derive it from `plugins` alone — a
    /// candidate that was reached and failed is absent from `plugins` too.
    pub scanned_paths: Vec<String>,
    #[serde(default)]
    pub total_candidates: usize,
    #[serde(default)]
    pub scanned_candidates: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<usize>,
}

/// A plugin binary quarantined after its scan helper crashed or timed out.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QuarantinedPlugin {
    pub path: String,
    /// The process-level failure that triggered quarantine, verbatim from the
    /// scan helper.
    pub reason: String,
    pub quarantined_at_ms: u64,
}
