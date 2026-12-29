use super::super::registry::GraphRegistry;
use super::super::wire::GraphCommandPayload;
use crate::commands::graph_refusals::GraphRefusal;
use daw_dsp::grand_boule::parameters::midi_to_key;
use daw_engine::scheduler::{BuiltinEffectType, GrandBoulePreviewEvent, GraphCommand};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrandBoulePreviewAddress {
    pub(in crate::commands::graph) track_id: String,
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) generation: String,
}

impl GrandBoulePreviewAddress {
    pub(in crate::commands::graph) fn resolve(
        &self,
        registry: &GraphRegistry,
    ) -> Result<usize, GraphRefusal> {
        let device = registry
            .devices
            .get(&self.device_id)
            .filter(|device| {
                device.strip_id == self.track_id
                    && registry
                        .strips
                        .get(&self.track_id)
                        .is_some_and(|strip| strip.device_ids.contains(&self.device_id))
            })
            .ok_or(GraphRefusal::PreviewTargetOffStrip)?;
        if device.builtin() != Some(BuiltinEffectType::GrandBoule) {
            return Err(GraphRefusal::PreviewTargetNotGrandBoule);
        }
        let incarnation = registry
            .engine_incarnation()
            .ok_or(GraphRefusal::PreviewIncarnationUnavailable)?;
        if self.generation != grand_boule_preview_generation(&incarnation, device.native_effect_id)
        {
            return Err(GraphRefusal::PreviewGenerationStale);
        }
        Ok(device.native_effect_id)
    }
}

pub(in crate::commands::graph) fn grand_boule_preview_addresses(
    commands: &[GraphCommandPayload],
) -> impl Iterator<Item = &GrandBoulePreviewAddress> {
    commands.iter().filter_map(|command| match command {
        GraphCommandPayload::StartGrandBoulePreview { target, .. }
        | GraphCommandPayload::ReleaseGrandBoulePreview { target, .. } => Some(target),
        _ => None,
    })
}

pub(in crate::commands::graph) fn grand_boule_preview_generation(
    incarnation: &str,
    effect_id: usize,
) -> String {
    let mut hash = Sha256::new();
    hash.update(incarnation.as_bytes());
    hash.update(effect_id.to_le_bytes());
    hash.finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(in crate::commands::graph) fn start_grand_boule_preview(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    target: &GrandBoulePreviewAddress,
    strike_id: &NonZeroU32,
    note: &u8,
    velocity: &f64,
) -> Result<(), GraphRefusal> {
    if midi_to_key(*note).is_none() {
        return Err(GraphRefusal::PreviewNoteOutOfRange);
    }
    let normalized_velocity = *velocity as f32;
    if !(0.0..=1.0).contains(velocity) || normalized_velocity == 0.0 {
        return Err(GraphRefusal::PreviewVelocityOutOfRange);
    }
    ops.push(GraphCommand::SendGrandBoulePreview(
        target.resolve(registry)?,
        GrandBoulePreviewEvent::Attack {
            strike_id: *strike_id,
            note: *note,
            velocity: normalized_velocity,
        },
    ));
    Ok(())
}

pub(in crate::commands::graph) fn release_grand_boule_preview(
    registry: &mut GraphRegistry,
    ops: &mut Vec<GraphCommand>,
    target: &GrandBoulePreviewAddress,
    strike_id: &NonZeroU32,
) -> Result<(), GraphRefusal> {
    ops.push(GraphCommand::SendGrandBoulePreview(
        target.resolve(registry)?,
        GrandBoulePreviewEvent::Release {
            strike_id: *strike_id,
        },
    ));
    Ok(())
}
