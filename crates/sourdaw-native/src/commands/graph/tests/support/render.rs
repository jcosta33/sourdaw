use super::batches::sample_pool;
use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::wire::*;
use crate::commands::levain::LevainBankStore;
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;

pub(in crate::commands::graph::tests) fn map_offline_against(
    batch: &GraphBatchPayload,
    state: &AppState,
) -> Result<(Vec<GraphCommand>, Vec<BoundHostedInstance>), String> {
    let mut hosted = hosted_instances_offline(state).map_err(|refusal| refusal.to_string())?;
    let ops = map_offline_batch(
        batch,
        &sample_pool(),
        &mut LevainBankStore::default(),
        48_000.0,
        &mut hosted,
    )
    .map_err(|refusal| refusal.to_string())?;
    Ok((ops, hosted.bound()))
}

#[derive(Default)]
pub(in crate::commands::graph::tests) struct RunningHostedEffect {
    processed_frames: usize,
}

impl daw_engine::plugin_slot::NativePlugin for RunningHostedEffect {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        for frame in 0..frames {
            let phase = self.processed_frames as f32;
            left[frame] += (phase + 17.0) / 8192.0;
            right[frame] -= (phase * 3.0 + 7.0) / 8192.0;
            self.processed_frames += 1;
        }
    }

    fn name(&self) -> &str {
        "Running Hosted Effect Fixture"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

/// Every latency a batch declares, as `(position, effect id, figure, line
/// present)`.
pub(in crate::commands::graph::tests) fn latency_declarations(
    ops: &[GraphCommand],
) -> Vec<(usize, usize, usize, bool)> {
    ops.iter()
        .enumerate()
        .filter_map(|(position, op)| match op {
            GraphCommand::SetEffectLatency {
                effect_id,
                latency_frames,
                dry_delay,
            } => Some((position, *effect_id, *latency_frames, dry_delay.is_some())),
            _ => None,
        })
        .collect()
}
