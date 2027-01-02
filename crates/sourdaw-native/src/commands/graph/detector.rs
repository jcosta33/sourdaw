use daw_plugin_host::traits::Vst3LiveAudioPortId;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::commands::graph) enum DetectorEndpointPort {
    Clap(u32),
    Vst3(Vst3LiveAudioPortId),
    Vst3Project(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::commands::graph) struct DetectorTarget {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) engine_plugin_id: usize,
    pub(in crate::commands::graph) engine_incarnation: String,
    pub(in crate::commands::graph) port: DetectorEndpointPort,
}
