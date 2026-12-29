use super::super::device::{AttachedCrumbs, HostedInstances};
use super::super::mapping::map_batch;
use super::super::offline::{add_scheduled_note_events, scheduled_note_events};
use super::super::registry::GraphRegistry;
use super::super::wire::{GraphBatchPayload, GraphCommandPayload, MAX_BATCH_COMMANDS};
use crate::commands::graph_refusals::MappingFault;
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::ScheduledNoteEvents;
use crate::state::TimelineSamplePool;
use serde::Deserialize;
use std::collections::HashMap;

/// How many offline mapping sessions this process keeps alive at once.
///
/// A session is one backend's probe registry kept across applies so `prior`
/// does not have to re-cross the wire every batch (the O(N²) accumulation the
/// stateless path pays). Renders are serialized behind the app's render lock,
/// so one is the working set; the headroom covers a disposed backend whose
/// session has not been evicted yet. Eviction is least-recently-used and is
/// never a fault by itself: an evicted caller gets [`MappingFault::SessionUnknown`]
/// and re-establishes with its full prior, landing exactly where the
/// stateless path always was.
pub(in crate::commands::graph) const MAX_MAPPING_SESSIONS: usize = 4;

/// One kept probe registry: the graph a session's accepted commands built,
/// and the count of those commands (`revision`) that names which history it
/// represents. `scheduled` is the note events that history already schedules
/// at each device, so a resume counts them against the offline ceiling as a
/// replay would.
pub(in crate::commands::graph) struct GraphMappingSession {
    pub(in crate::commands::graph) registry: GraphRegistry,
    pub(in crate::commands::graph) scheduled: ScheduledNoteEvents,
    pub(in crate::commands::graph) revision: u64,
    pub(in crate::commands::graph) touched: u64,
}

/// The process-wide store of offline mapping sessions (`AppState`'s
/// `graph_mapping_sessions`). Control-side only: nothing here is reachable
/// from the audio thread, and a session holds registries — ids and strip
/// facts — never PCM.
#[derive(Default)]
pub struct GraphMappingSessions {
    pub(in crate::commands::graph) sessions: HashMap<String, GraphMappingSession>,
    pub(in crate::commands::graph) touch_counter: u64,
}

impl GraphMappingSessions {
    /// The kept registry for `session_id` at exactly `revision`, cloned so the
    /// caller can map onto it without committing, or `None` when this process
    /// does not hold that history.
    pub(in crate::commands::graph) fn resume(
        &mut self,
        session_id: &str,
        revision: u64,
    ) -> Option<(GraphRegistry, ScheduledNoteEvents)> {
        self.touch_counter += 1;
        let touch = self.touch_counter;
        let session = self.sessions.get_mut(session_id)?;
        if session.revision != revision {
            return None;
        }
        session.touched = touch;
        Some((session.registry.clone(), session.scheduled.clone()))
    }

    /// Keep `registry` as `session_id`'s state at `revision`, evicting the
    /// least-recently-touched session past [`MAX_MAPPING_SESSIONS`].
    pub(in crate::commands::graph) fn store(
        &mut self,
        session_id: &str,
        registry: GraphRegistry,
        scheduled: ScheduledNoteEvents,
        revision: u64,
    ) {
        self.touch_counter += 1;
        let touched = self.touch_counter;
        self.sessions.insert(
            session_id.to_string(),
            GraphMappingSession {
                registry,
                scheduled,
                revision,
                touched,
            },
        );
        while self.sessions.len() > MAX_MAPPING_SESSIONS {
            let Some(oldest) = self
                .sessions
                .iter()
                .min_by_key(|(_, session)| session.touched)
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.sessions.remove(&oldest);
        }
    }
}

/// The wire shape of [`map_graph_batch`]'s optional `session` argument —
/// hand-mirrored in `nativeGraphTransport.ts` like every other payload here.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::commands::graph) struct MappingSessionKeyPayload {
    pub(in crate::commands::graph) session_id: String,
    /// How many commands the caller has had accepted so far — the history the
    /// kept registry must represent for a resume to be sound.
    pub(in crate::commands::graph) revision: u64,
}

/// Replay already-accepted history onto a fresh registry, one ceiling-sized
/// chunk at a time, answering the note events that history schedules. Concatenated session history can exceed what a single
/// honest batch may carry; packing it into one `GraphBatchPayload` would
/// refuse commands this process already took. Each chunk is at most
/// [`MAX_BATCH_COMMANDS`] so the incoming batch still meets the same ceiling.
pub(in crate::commands::graph) fn replay_prior_commands(
    mut commands: Vec<GraphCommandPayload>,
    timeline_lease: Option<&str>,
    registry: &mut GraphRegistry,
    samples: &TimelineSamplePool,
    sample_rate: f32,
    hosted: &mut HostedInstances,
    levain_banks: &mut LevainBankStore,
) -> Result<ScheduledNoteEvents, MappingFault> {
    let mut scheduled = ScheduledNoteEvents::new();
    while !commands.is_empty() {
        let rest = if commands.len() > MAX_BATCH_COMMANDS {
            commands.split_off(MAX_BATCH_COMMANDS)
        } else {
            Vec::new()
        };
        let replay = GraphBatchPayload {
            schema_version: 1,
            timeline_lease: timeline_lease.map(str::to_string),
            correlation: None,
            replace_topology: false,
            commands,
        };
        let mapped = map_batch(
            &replay,
            registry,
            samples,
            sample_rate,
            &mut *hosted,
            &mut AttachedCrumbs::default(),
            levain_banks,
        )
        .map_err(|reason| MappingFault::PriorNoLongerMaps {
            reason: Box::new(reason),
        })?;
        add_scheduled_note_events(&mut scheduled, &scheduled_note_events(&mapped.ops));
        commands = rest;
    }
    Ok(scheduled)
}
