use super::super::mapping::grand_boule_preview_generation;
use super::super::wire::{GrandBoulePreviewTargetPayload, StripReportPayload};
use super::state::GraphRegistry;
use super::strips::StripKind;
use crate::commands::graph_refusals::GraphRefusal;
use daw_engine::scheduler::BuiltinEffectType;

/// Record a strip whose report the batch owes, once, in first-touch order.
pub(in crate::commands::graph) fn touch(touched: &mut Vec<String>, strip_id: &str) {
    if !touched.iter().any(|id| id == strip_id) {
        touched.push(strip_id.to_string());
    }
}

/// A final pass over `registry`, reporting what each named strip's chain
/// really holds — never an echo of any one command's request.
pub(in crate::commands::graph) fn strip_reports(
    registry: &GraphRegistry,
    strip_ids: &[String],
) -> Result<Vec<StripReportPayload>, GraphRefusal> {
    strip_ids
        .iter()
        .map(|strip_id| {
            let entry =
                registry
                    .strips
                    .get(strip_id)
                    .ok_or_else(|| GraphRefusal::UnknownStrip {
                        command: "strip report",
                        strip_id: strip_id.clone(),
                    })?;
            Ok(StripReportPayload {
                kind: match entry.kind {
                    StripKind::Track => "track",
                    StripKind::Bus => "bus",
                },
                id: strip_id.clone(),
                device_ids: entry.device_ids.clone(),
                grand_boule_preview_targets: Vec::new(),
            })
        })
        .collect()
}

pub(in crate::commands::graph) fn populate_grand_boule_preview_targets(
    registry: &GraphRegistry,
    reports: &mut [StripReportPayload],
) {
    let Some(incarnation) = registry.engine_incarnation() else {
        return;
    };
    for report in reports {
        report.grand_boule_preview_targets = report
            .device_ids
            .iter()
            .filter_map(|device_id| {
                let device = registry.devices.get(device_id)?;
                if device.strip_id != report.id
                    || device.builtin() != Some(BuiltinEffectType::GrandBoule)
                {
                    return None;
                }
                Some(GrandBoulePreviewTargetPayload {
                    device_id: device_id.clone(),
                    generation: grand_boule_preview_generation(
                        &incarnation,
                        device.native_effect_id,
                    ),
                })
            })
            .collect();
    }
}

/// The live report a plugin unload publishes only when its strip release was fenced.
pub(crate) fn live_strip_reports(
    registry: &GraphRegistry,
    strip_ids: &[String],
) -> Result<Vec<StripReportPayload>, GraphRefusal> {
    let mut reports = strip_reports(registry, strip_ids)?;
    populate_grand_boule_preview_targets(registry, &mut reports);
    Ok(reports)
}
