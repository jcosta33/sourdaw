use crate::commands::graph::StripReportPayload;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_plugin_host::PluginParameter;
use serde::Deserialize;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginInstance {
    pub instance_id: PluginInstanceId,
    pub plugin_id: PluginId,
    pub name: String,
    pub parameters: Vec<PluginParameter>,
    pub is_active: bool,
    /// Raw CLAP latency, in frames of the rate the native side activated this
    /// instance at. Informational only: `latency_ms` is the same figure already
    /// converted against that rate, and duplicating the conversion is how the
    /// two drift apart.
    pub latency_samples: u32,
    /// Latency in milliseconds, converted host-side at the activation sample rate.
    /// This is the value the frontend feeds into latency compensation.
    pub latency_ms: f64,
    /// How long the plugin keeps sounding after its input stops — a reverb's
    /// decay, a delay's repeats — in frames of that same activation rate.
    ///
    /// Frames rather than milliseconds, unlike the latency beside it: both
    /// formats reserve the top of the range for a tail that never ends, and a
    /// converted sentinel is an ordinary duration nothing downstream can tell
    /// apart from a real one.
    ///
    /// Read at load like the latency, and revised the same way when the plugin
    /// announces a new one — over `plugin-tail-changed` rather than in this
    /// value, which is the reading at load and nothing later.
    pub tail_samples: u32,
    /// Where that load-time tail read falls in the order every tail the host
    /// reports takes (see `host::tail_watcher::next_tail_sequence`), taken at
    /// the same read. A `plugin-tail-changed` event or `read_plugin_tails`
    /// answer numbered at or below it was read before this load, so it came
    /// from an earlier instance that held the same id.
    pub tail_sequence: u64,
    pub engine_plugin_id: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vst3_stream_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PluginActivationReply {
    #[serde(flatten)]
    pub instance: PluginInstance,
    pub disposition: PluginActivationDisposition,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginActivationDisposition {
    Loaded,
    Adopted,
}

/// A native `unload_plugin`'s reply.
///
/// `reports` is the final chain of every strip an unloaded instance's release
/// touched, exactly as `apply_graph_commands`'s own `reports` describe a
/// batch — because an unload changes native strip state with no batch of its
/// own, and a caller whose mirror of that state only ever updates from a
/// batch's reports would otherwise go stale the moment an unload releases a
/// chain entry, landing its next insert at the wrong native index.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginUnloadReply {
    pub unloaded_instance_ids: Vec<String>,
    pub errors: Vec<String>,
    pub reports: Vec<StripReportPayload>,
}

/// The host backend a registry row's format resolves to.
///
/// An enum rather than a bool so [`create_hosted_runtime`]'s factory switch
/// stays exhaustive: adding a backend adds an arm the compiler demands be
/// written, instead of a string somebody remembers to add to a `match`.
#[derive(Clone, Copy, Debug)]
pub(crate) enum HostBackend {
    /// `ClapWrapper`.
    Clap,
    /// `Vst3Wrapper`.
    Vst3,
}

impl HostBackend {
    /// How this format is named to a user, in the spelling its own vendors use.
    /// Not the wire name: `vst3` is a protocol token and "VST3" is a word.
    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::Clap => "CLAP",
            Self::Vst3 => "VST3",
        }
    }
}
