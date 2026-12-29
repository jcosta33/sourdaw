use super::wire::{ClapDetectorTargetPayload, Vst3DetectorTargetPayload};
use daw_plugin_host::traits::Vst3LiveAudioPortId;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::commands::graph) enum DetectorEndpointPort {
    Clap(u32),
    Vst3(Vst3LiveAudioPortId),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::commands::graph) struct DetectorTarget {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) instance_id: String,
    pub(in crate::commands::graph) engine_plugin_id: usize,
    pub(in crate::commands::graph) engine_incarnation: String,
    pub(in crate::commands::graph) port: DetectorEndpointPort,
}

impl From<&ClapDetectorTargetPayload> for DetectorTarget {
    fn from(target: &ClapDetectorTargetPayload) -> Self {
        Self {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id: target.engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port: DetectorEndpointPort::Clap(target.port_id),
        }
    }
}

impl From<&Vst3DetectorTargetPayload> for DetectorTarget {
    fn from(target: &Vst3DetectorTargetPayload) -> Self {
        Self {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id: target.engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port: DetectorEndpointPort::Vst3(target.port_identity),
        }
    }
}
