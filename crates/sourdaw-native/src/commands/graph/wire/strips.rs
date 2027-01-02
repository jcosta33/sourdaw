use daw_plugin_host::traits::Vst3LiveAudioPortId;
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StripStatePayload {
    pub gain: f64,
    pub pan: f64,
    pub muted: bool,
    pub solo_gated: bool,
    /// Whether `solo_gated` is the shared planner's resolved gate and must be
    /// used as-is instead of re-derived from the raw solo fields below.
    #[serde(default)]
    pub solo_gate_authoritative: bool,
    #[serde(default)]
    pub direct_output_muted: bool,
    pub vca_multiplier: f64,
    #[serde(default)]
    pub soloed: bool,
    #[serde(default)]
    pub solo_safe: bool,
    #[serde(default)]
    pub vca_id: Option<String>,
}

/// Project truth's `Device`, mirrored. `deviceState` is opaque to this
/// backend and ignored. A device naming an `externalInstanceId` the engine
/// already owns is spliced onto the strip by that instance's own effect id
/// ([`map_device`]); one naming a plugin the engine does not hold has no
/// native body and follows the degradation law in [`native_body`].
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePayload {
    #[serde(default)]
    pub grinder_model: Option<GrinderModelPayload>,
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub device_type: String,
    #[serde(default)]
    pub bypassed: bool,
    #[serde(default)]
    pub parameter_values: HashMap<String, f64>,
    #[serde(default)]
    pub external_plugin_id: Option<String>,
    #[serde(default)]
    pub external_instance_id: Option<String>,
    /// The Levain sample bank this device sounds, as `commands::levain` keys
    /// it. Absent for every other device type, and absent on a Levain whose
    /// producer registered no bank — which refuses the device rather than
    /// splicing a bankless, and therefore mute, sampler onto the strip.
    #[serde(default)]
    pub sample_bank_key: Option<String>,
    /// This device's whole modulation-assignment table, present only for a
    /// bacteria device (#4685 slice 2). Absent means the project has
    /// committed no `deviceState` chunk yet for this device — the same
    /// absence [`Self::sample_bank_key`] carries for the same reason — and
    /// is read as an empty table, not as "leave whatever the engine already
    /// holds": construction always builds a fresh instance, so there is
    /// nothing to leave. `map_device` refuses the whole batch when this is
    /// present on any device that is not a plain built-in bacteria device —
    /// one naming no `external_instance_id` or `external_plugin_id`, whose
    /// type resolves to `BuiltinEffectType::Bacteria` — checked ahead of
    /// every arm that could otherwise admit the device with the field
    /// silently dropped.
    #[serde(default)]
    pub mod_assignments: Option<Vec<ModAssignmentPayload>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrinderModelPayload {
    pub(in crate::commands::graph) request_id: String,
    pub(in crate::commands::graph) model_json: String,
}

/// One row of a bacteria device's modulation-assignment table, mirrored from
/// `NumericBacteriaModAssignment`
/// (`src/modules/Bacteria/models/BacteriaModulationIds.ts`) — the shape the
/// wire already carries once the UI table has been mapped onto the engine's
/// own source/target grammar and amount scale.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModAssignmentPayload {
    pub source_id: u8,
    pub target_param: u16,
    pub amount: f32,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DetectorChannelPayload {
    Left,
    Right,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClapAuxSourcePayload {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) port_id: u32,
    pub(in crate::commands::graph) layout_witness: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vst3AuxSourcePayload {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) port_name: String,
    pub(in crate::commands::graph) layout_witness: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClapDetectorTargetPayload {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) engine_plugin_id: Option<usize>,
    pub(in crate::commands::graph) engine_incarnation: String,
    pub(in crate::commands::graph) port_id: u32,
    pub(in crate::commands::graph) project_endpoint: Option<ProjectClapDetectorEndpoint>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::graph) struct ProjectClapDetectorEndpoint {
    pub(in crate::commands::graph) track_id: String,
    pub(in crate::commands::graph) descriptor_id: String,
    pub(in crate::commands::graph) stopped_fence: u64,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Vst3DetectorTargetPayload {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) engine_plugin_id: Option<usize>,
    pub(in crate::commands::graph) engine_incarnation: String,
    pub(in crate::commands::graph) port_identity: Option<Vst3LiveAudioPortId>,
    pub(in crate::commands::graph) project_endpoint: Option<ProjectVst3DetectorEndpoint>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::graph) struct ProjectVst3DetectorEndpoint {
    pub(in crate::commands::graph) track_id: String,
    pub(in crate::commands::graph) descriptor_id: String,
    pub(in crate::commands::graph) port_name: String,
    pub(in crate::commands::graph) stopped_fence: u64,
}

/// The fields of [`GraphCommandPayload::ReleaseLiveHolds`], a type of its own so
/// that a field it does not name fails to decode.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseLiveHoldsPayload {
    // Wide enough that a channel outside 0..=15 decodes and is refused by name.
    pub(in crate::commands::graph) channel: Option<i16>,
    pub(in crate::commands::graph) holds: Option<Vec<LiveHoldPayload>>,
}

/// One live hold a release can let go.
#[derive(Debug, Deserialize, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum LiveHoldPayload {
    Sustain,
    Sostenuto,
    Soft,
    Wheel,
}
