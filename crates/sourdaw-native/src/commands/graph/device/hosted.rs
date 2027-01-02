use super::super::detector::{DetectorEndpointPort, DetectorTarget};
use super::super::registry::GraphRegistry;
use super::super::wire::{ClapDetectorTargetPayload, Vst3DetectorTargetPayload};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::offline_plugins::OFFLINE_NOTE_EVENT_CEILING;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::EnginePluginInstanceData;
use daw_engine::midi::note_store::MIDI_NOTE_STORE_CAPACITY;
use daw_engine::timeline::{DetectorPort, DeviceKind};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::Weak;
use std::time::Duration;

/// The Crumbs instances the engine holds, and the ones a mapping named.
///
/// Device id → engine plugin id, which is the whole lookup a splice needs: the
/// instance id *is* the device id. It records every hit because the result
/// payload owes the caller more than the instances this call's own attach pass
/// took — a repair rebuilds the strips over instances that were attached long
/// before the call began, and its `retractEveryCrumbsEngineAttachment` empties
/// the caller's mirror on the way. Nothing re-attaches those: the repair does
/// not release the engine, so the slots stay `Attached` and no attach pass will
/// ever mention them again. Reporting what the batch *found* is what refills
/// the mirror.
///
/// A hit is recorded even when the strip then omits the device: a non-carried
/// strip still names the instance, and the caller's mirror is about what the
/// engine holds, not about what this topology splices.
#[derive(Default)]
pub(in crate::commands::graph) struct AttachedCrumbs {
    pub(in crate::commands::graph) instances: HashMap<String, usize>,
    pub(in crate::commands::graph) found: BTreeSet<String>,
}

impl AttachedCrumbs {
    pub(in crate::commands::graph) fn new(instances: HashMap<String, usize>) -> Self {
        Self {
            instances,
            found: BTreeSet::new(),
        }
    }

    /// The engine plugin id this device's instance holds, recorded as named.
    pub(in crate::commands::graph) fn find(&mut self, device_id: &str) -> Option<usize> {
        let plugin_id = *self.instances.get(device_id)?;
        self.found.insert(device_id.to_string());
        Some(plugin_id)
    }

    /// Every instance this call can honestly say the engine holds and this
    /// batch named: what the mapping found already attached, unioned with what
    /// the caller's own attach pass took, deduplicated and in a stable order.
    pub(in crate::commands::graph) fn named_with(
        &self,
        attached_by_this_call: &[String],
    ) -> Vec<String> {
        let mut named = self.found.clone();
        named.extend(attached_by_this_call.iter().cloned());
        named.into_iter().collect()
    }
}

/// One instance the engine already owns, as a device may bind to it: the
/// effect-table id the load reserved, and how it splices into a strip chain.
///
/// `Copy` because the map holding these is read once per batch and every
/// lookup only ever needs a snapshot of the two numbers, never the instance
/// itself.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct EngineOwnedDevice {
    pub(crate) engine_plugin_id: usize,
    pub(crate) chain_kind: DeviceKind,
}

/// Which graph a batch's hosted devices are bound into, which decides what a
/// device naming an attached instance becomes.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(in crate::commands::graph) enum HostedBindingLaw {
    /// The live engine's graph: a device splices the very instance the engine
    /// holds, wherever it sits, because that instance runs whether or not a
    /// strip sounds.
    #[default]
    Engine,
    /// An offline render's graph: a device on a sounding strip gets an
    /// independent offline instance of the effect or instrument the live one
    /// is, built for this render alone, under the live instance's own engine
    /// plugin id (`commands::offline_plugins`). A device on a strip that
    /// contributes nothing is omitted, so no instance is built for silence.
    Offline,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct OfflineVst3DetectorRequest {
    pub(crate) effect_id: usize,
    pub(crate) descriptor_id: String,
    pub(crate) port_name: String,
}

/// The hosted plugin instances a batch's devices may bind to, under one
/// [`HostedBindingLaw`], and — offline — the ones the batch bound.
///
/// The one decision for both offline seams: `render_graph_offline` builds
/// instances for exactly what [`Self::bound`] answers after mapping, and
/// `map_graph_batch` maps against the same selection and discards the ops, so
/// the probe admits and refuses exactly what the render does.
#[derive(Debug, Default)]
pub(crate) struct HostedInstances {
    pub(in crate::commands::graph) law: HostedBindingLaw,
    pub(in crate::commands::graph) instances: HashMap<String, HostedInstance>,
    project_detector_effect: Option<ProjectDetectorEffect>,
    offline_vst3_detector: Option<OfflineVst3DetectorRequest>,
    pub(in crate::commands::graph) engine_incarnation: Option<String>,
    /// Instance id → the first device that bound it. Offline only.
    pub(in crate::commands::graph) bound: BTreeMap<String, String>,
}

/// Expected identity for the standalone saved-route edit being mapped.
#[derive(Debug)]
struct ProjectDetectorEffect {
    engine_plugin_id: usize,
    descriptor_id: String,
    format: &'static str,
}

/// One instance a device may bind to: where it splices, the plugin's name for
/// the refusals that are about it, and — offline — the live runtime the
/// snapshot saw.
#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct HostedInstance {
    pub(in crate::commands::graph) device: EngineOwnedDevice,
    pub(in crate::commands::graph) plugin_name: String,
    pub(in crate::commands::graph) format: String,
    pub(in crate::commands::graph) descriptor_id: String,
    pub(in crate::commands::graph) touch_generation: Option<u64>,
    pub(in crate::commands::graph) touch_parameters: Vec<u32>,
    /// Weak, so the snapshot never keeps a runtime alive or becomes the one
    /// whose drop tears a plugin down. The engine law binds no snapshot and
    /// holds an empty one.
    pub(in crate::commands::graph) live_runtime: Weak<SharedHostedPlugin>,
}

/// One instance an offline render bound, as the render builds it, with the
/// identity it was mapped under: the build refuses a live record that no longer
/// holds the very runtime the mapping saw.
#[derive(Clone, Debug)]
pub(crate) struct BoundHostedInstance {
    pub(crate) instance_id: String,
    /// The first device that named it, for refusals.
    pub(crate) device_id: String,
    pub(crate) plugin_name: String,
    /// The id the render's own graph registers the offline instance under —
    /// the one the batch was mapped with, whatever the live engine calls the
    /// instance by the time it is built.
    pub(crate) engine_plugin_id: usize,
    pub(crate) chain_kind: DeviceKind,
    /// The live runtime the mapping saw: its load is the identity, because an
    /// engine plugin id restarts with the engine and a reload can reuse a name.
    pub(crate) live_runtime: Weak<SharedHostedPlugin>,
}

impl PartialEq for BoundHostedInstance {
    fn eq(&self, other: &Self) -> bool {
        self.instance_id == other.instance_id
            && self.device_id == other.device_id
            && self.plugin_name == other.plugin_name
            && self.engine_plugin_id == other.engine_plugin_id
            && self.chain_kind == other.chain_kind
            && Weak::ptr_eq(&self.live_runtime, &other.live_runtime)
    }
}

impl Eq for BoundHostedInstance {}

impl HostedInstances {
    /// The live engine's own instances.
    #[cfg(test)]
    pub(in crate::commands::graph) fn engine(
        instances: HashMap<String, EngineOwnedDevice>,
    ) -> Self {
        Self {
            law: HostedBindingLaw::Engine,
            instances: instances
                .into_iter()
                .map(|(instance_id, device)| {
                    (
                        instance_id,
                        HostedInstance {
                            device,
                            plugin_name: String::new(),
                            format: String::new(),
                            descriptor_id: String::new(),
                            touch_generation: None,
                            touch_parameters: Vec::new(),
                            live_runtime: Weak::new(),
                        },
                    )
                })
                .collect(),
            engine_incarnation: None,
            bound: BTreeMap::new(),
            project_detector_effect: None,
            offline_vst3_detector: None,
        }
    }

    pub(in crate::commands::graph) fn snapshot(
        law: HostedBindingLaw,
        engine_incarnation: Option<String>,
        engine_plugins: &HashMap<String, EnginePluginInstanceData>,
    ) -> Self {
        Self {
            law,
            engine_incarnation,
            instances: engine_plugins
                .iter()
                .map(|(instance_id, instance)| {
                    (
                        instance_id.clone(),
                        HostedInstance {
                            device: EngineOwnedDevice {
                                engine_plugin_id: instance.engine_plugin_id,
                                chain_kind: instance.chain_kind,
                            },
                            plugin_name: instance.name.clone(),
                            format: instance.load_resolution.entry.format.clone(),
                            descriptor_id: instance.load_resolution.entry.descriptor_id.clone(),
                            touch_generation: (instance.load_resolution.entry.format == "vst3")
                                .then(|| instance.runtime.parameter_event_generation()),
                            touch_parameters: instance
                                .parameters
                                .iter()
                                .filter(|parameter| {
                                    parameter.is_automatable && !parameter.is_read_only
                                })
                                .map(|parameter| parameter.id)
                                .collect(),
                            live_runtime: Arc::downgrade(&instance.runtime),
                        },
                    )
                })
                .collect(),
            bound: BTreeMap::new(),
            project_detector_effect: None,
            offline_vst3_detector: None,
        }
    }

    pub(in crate::commands::graph) fn set_offline_vst3_detector(
        &mut self,
        request: Option<OfflineVst3DetectorRequest>,
    ) {
        self.offline_vst3_detector = request;
    }

    pub(in crate::commands::graph) fn offline_vst3_detector(
        &self,
    ) -> Option<&OfflineVst3DetectorRequest> {
        self.offline_vst3_detector.as_ref()
    }

    pub(in crate::commands::graph) fn instance_descriptor_id(
        &self,
        instance_id: &str,
    ) -> Option<&str> {
        self.instances
            .get(instance_id)
            .map(|instance| instance.descriptor_id.as_str())
    }

    /// Set the expected identity for a standalone saved-route detector edit.
    pub(in crate::commands::graph) fn set_project_detector_effect(
        &mut self,
        engine_plugin_id: usize,
        descriptor_id: String,
        format: &'static str,
    ) {
        self.project_detector_effect = Some(ProjectDetectorEffect {
            engine_plugin_id,
            descriptor_id,
            format,
        });
    }

    pub(in crate::commands::graph) fn clap_detector_target(
        &self,
        target: &ClapDetectorTargetPayload,
        registry: &GraphRegistry,
    ) -> Result<DetectorTarget, GraphRefusal> {
        let engine_plugin_id = match (&target.project_endpoint, target.engine_plugin_id) {
            (None, Some(effect_id)) => effect_id,
            (Some(project), None) => {
                let device = registry
                    .device(&target.device_id)
                    .ok_or(GraphRefusal::DetectorEndpoint)?;
                if device.strip_id() != project.track_id.as_str() {
                    return Err(GraphRefusal::DetectorStale);
                }
                match self.law {
                    HostedBindingLaw::Engine => {
                        self.project_detector_effect
                            .as_ref()
                            .filter(|effect| effect.format == "clap")
                            .ok_or(GraphRefusal::DetectorStale)?
                            .engine_plugin_id
                    }
                    HostedBindingLaw::Offline => {
                        let instance = self
                            .instances
                            .get(&target.instance_id)
                            .ok_or(GraphRefusal::DetectorEndpoint)?;
                        if instance.format != "clap"
                            || project.descriptor_id.is_empty()
                            || instance.descriptor_id != project.descriptor_id
                        {
                            return Err(GraphRefusal::DetectorStale);
                        }
                        instance.device.engine_plugin_id
                    }
                }
            }
            _ => return Err(GraphRefusal::DetectorStale),
        };
        Ok(DetectorTarget {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port: DetectorEndpointPort::Clap(target.port_id),
        })
    }

    pub(in crate::commands::graph) fn vst3_detector_target(
        &self,
        target: &Vst3DetectorTargetPayload,
        registry: &GraphRegistry,
    ) -> Result<DetectorTarget, GraphRefusal> {
        let (engine_plugin_id, port) = match (
            &target.project_endpoint,
            target.engine_plugin_id,
            target.port_identity,
        ) {
            (None, Some(effect_id), Some(identity)) => {
                (effect_id, DetectorEndpointPort::Vst3(identity))
            }
            (Some(project), None, None) => {
                if project.port_name.is_empty() {
                    return Err(GraphRefusal::DetectorPort);
                }
                let device = registry
                    .device(&target.device_id)
                    .ok_or(GraphRefusal::DetectorEndpoint)?;
                if device.strip_id() != project.track_id.as_str() {
                    return Err(GraphRefusal::DetectorStale);
                }
                match self.law {
                    HostedBindingLaw::Engine => {
                        let effect = self
                            .project_detector_effect
                            .as_ref()
                            .filter(|effect| effect.format == "vst3")
                            .ok_or(GraphRefusal::DetectorStale)?;
                        (
                            effect.engine_plugin_id,
                            DetectorEndpointPort::Vst3Project(project.port_name.clone()),
                        )
                    }
                    HostedBindingLaw::Offline => {
                        let instance = self
                            .instances
                            .get(&target.instance_id)
                            .ok_or(GraphRefusal::DetectorEndpoint)?;
                        if instance.format != "vst3"
                            || project.descriptor_id.is_empty()
                            || instance.descriptor_id != project.descriptor_id
                        {
                            return Err(GraphRefusal::DetectorStale);
                        }
                        (
                            instance.device.engine_plugin_id,
                            DetectorEndpointPort::Vst3Project(project.port_name.clone()),
                        )
                    }
                }
            }
            _ => return Err(GraphRefusal::DetectorStale),
        };
        Ok(DetectorTarget {
            device_id: target.device_id.clone(),
            instance_id: target.instance_id.clone(),
            engine_plugin_id,
            engine_incarnation: target.engine_incarnation.clone(),
            port,
        })
    }

    pub(in crate::commands::graph) fn detector_runtime(
        &self,
        target: &DetectorTarget,
    ) -> Result<Arc<SharedHostedPlugin>, GraphRefusal> {
        let incarnation_matches = match self.engine_incarnation.as_deref() {
            Some(expected) => target.engine_incarnation == expected,
            None => self.law == HostedBindingLaw::Offline && target.engine_incarnation.is_empty(),
        };
        if !incarnation_matches {
            return Err(GraphRefusal::DetectorStale);
        }
        let instance = self
            .instances
            .get(&target.instance_id)
            .ok_or(GraphRefusal::DetectorEndpoint)?;
        if instance.device.engine_plugin_id != target.engine_plugin_id {
            return Err(GraphRefusal::DetectorStale);
        }
        if instance.device.chain_kind != DeviceKind::Effect {
            return Err(GraphRefusal::DetectorPort);
        }
        instance
            .live_runtime
            .upgrade()
            .ok_or(GraphRefusal::DetectorStale)
    }

    pub(in crate::commands::graph) fn map_detector(
        &self,
        target: &DetectorTarget,
    ) -> Result<DetectorPort, GraphRefusal> {
        let runtime = self.detector_runtime(target)?;
        match &target.port {
            DetectorEndpointPort::Clap(port_id) => {
                let offline_descriptor_id = (self.law == HostedBindingLaw::Offline)
                    .then(|| {
                        self.instances
                            .get(&target.instance_id)
                            .map(|instance| instance.descriptor_id.as_str())
                            .ok_or(GraphRefusal::DetectorEndpoint)
                    })
                    .transpose()?;
                runtime
                    .try_with_control(Duration::from_millis(20), |plugin| {
                        if let Some(descriptor_id) = offline_descriptor_id {
                            if plugin.clap_descriptor_id() != Some(descriptor_id) {
                                return Err(GraphRefusal::DetectorStale);
                            }
                        } else if self.project_detector_effect.as_ref().is_some_and(|effect| {
                            effect.format != "clap"
                                || plugin.clap_descriptor_id()
                                    != Some(effect.descriptor_id.as_str())
                        }) {
                            return Err(GraphRefusal::DetectorStale);
                        }
                        let binding = plugin
                            .resolve_clap_detector_input(*port_id)
                            .ok_or(GraphRefusal::DetectorPort)?;
                        Ok(DetectorPort::Clap {
                            port_id: *port_id,
                            layout: binding.layout,
                            channel: binding.channel,
                        })
                    })
                    .map_err(detector_control_refusal)
            }
            // Mapping remains read-only. The live admission replaces this
            // token with the activated identity after its stopped UI visit.
            DetectorEndpointPort::Vst3(identity) => Ok(DetectorPort::Vst3 {
                token: identity.token(),
            }),
            DetectorEndpointPort::Vst3Project(port_name) => match self.law {
                HostedBindingLaw::Engine => runtime
                    .try_with_control(Duration::from_millis(20), |plugin| {
                        let Some(effect) = self
                            .project_detector_effect
                            .as_ref()
                            .filter(|effect| effect.format == "vst3")
                        else {
                            return Err(GraphRefusal::DetectorStale);
                        };
                        if plugin.vst3_descriptor_id() != Some(effect.descriptor_id.as_str()) {
                            return Err(GraphRefusal::DetectorStale);
                        }
                        Ok(DetectorPort::Vst3 { token: 0 })
                    })
                    .map_err(detector_control_refusal),
                HostedBindingLaw::Offline => {
                    let instance = self
                        .instances
                        .get(&target.instance_id)
                        .ok_or(GraphRefusal::DetectorEndpoint)?;
                    runtime
                        .try_with_control(Duration::from_millis(20), |plugin| {
                            if plugin.vst3_descriptor_id() != Some(instance.descriptor_id.as_str())
                            {
                                return Err(GraphRefusal::DetectorStale);
                            }
                            if plugin
                                .resolve_vst3_detector_input_by_name(port_name)
                                .is_none()
                            {
                                return Err(GraphRefusal::DetectorPort);
                            }
                            Ok(DetectorPort::Vst3 { token: 0 })
                        })
                        .map_err(detector_control_refusal)
                }
            },
        }
    }

    /// What a device naming `instance_id` splices as, or `None` when it is
    /// omitted from its chain.
    ///
    /// A miss refuses a sounding strip and omits the device from a silent one
    /// under either law: a strip built only to keep the routing graph faithful
    /// contributes silence, and the device's absence is what its report says.
    pub(in crate::commands::graph) fn bind(
        &mut self,
        device_id: &str,
        instance_id: &str,
        contributes_audio: bool,
    ) -> Result<Option<EngineOwnedDevice>, GraphRefusal> {
        let Some(instance) = self.instances.get(instance_id) else {
            if contributes_audio {
                return Err(GraphRefusal::HostedInstanceNotAttached {
                    device_id: device_id.to_string(),
                    instance_id: instance_id.to_string(),
                });
            }
            return Ok(None);
        };
        match self.law {
            HostedBindingLaw::Engine => Ok(Some(instance.device)),
            HostedBindingLaw::Offline => {
                if !contributes_audio {
                    return Ok(None);
                }
                self.bound
                    .entry(instance_id.to_string())
                    .or_insert_with(|| device_id.to_string());
                Ok(Some(instance.device))
            }
        }
    }

    /// The most note events one `schedule-midi` batch may carry under this law.
    pub(in crate::commands::graph) fn note_batch_ceiling(&self) -> usize {
        match self.law {
            HostedBindingLaw::Engine => MIDI_NOTE_STORE_CAPACITY,
            HostedBindingLaw::Offline => OFFLINE_NOTE_EVENT_CEILING,
        }
    }

    /// Every instance an offline mapping bound, in instance-id order.
    pub(crate) fn bound(&self) -> Vec<BoundHostedInstance> {
        self.bound
            .iter()
            .filter_map(|(instance_id, device_id)| {
                let instance = self.instances.get(instance_id)?;
                Some(BoundHostedInstance {
                    instance_id: instance_id.clone(),
                    device_id: device_id.clone(),
                    plugin_name: instance.plugin_name.clone(),
                    engine_plugin_id: instance.device.engine_plugin_id,
                    chain_kind: instance.device.chain_kind,
                    live_runtime: instance.live_runtime.clone(),
                })
            })
            .collect()
    }
}

/// The project's device type for the Crumbs sampler.
///
/// Mirrors `CRUMBS_DESCRIPTOR`'s `id`, which is the value the renderer
/// writes into every Crumbs device it creates. Not a `BuiltinEffectType` arm:
/// the engine builds no Crumbs body, because `commands::crumbs` already owns
/// one instance per device and the mapper borrows it.
pub(in crate::commands::graph) const CRUMBS_DEVICE_TYPE: &str = "builtin-crumbs";

pub(in crate::commands::graph) fn detector_control_refusal(
    error: crate::host::native_bridge::PluginControlError<GraphRefusal>,
) -> GraphRefusal {
    match error {
        crate::host::native_bridge::PluginControlError::Operation(reason) => reason,
        _ => GraphRefusal::DetectorUnavailable,
    }
}
