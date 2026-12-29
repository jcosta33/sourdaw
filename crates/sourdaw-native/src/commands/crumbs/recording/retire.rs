//! The retired-engine take handoff, an internal collaborator of the recording
//! owner: a take the audio thread had already handed off survives the engine
//! retirement, materialises off every shared lock, and emits its terminal
//! snapshot. It never transitions an engine slot and never depends on attach.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use daw_dsp::crumbs::sample::SampleData;

use super::super::state::{CrumbsState, DrainedCrumbsWork};
use super::emit_take;
#[cfg(test)]
use super::BEFORE_RETIRED_PCM;

pub(crate) fn finish_detached_crumbs(
    mut work: Vec<DrainedCrumbsWork>,
    state: &CrumbsState,
) -> Vec<DrainedCrumbsWork> {
    for work in &mut work {
        let claimed = work.take.as_ref().and_then(|take| {
            take.original_commit
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        });
        let mut commits = Vec::new();
        if let Some(commit) = claimed {
            commits.push(commit);
        }
        while let Ok(commit) = work.ends.commit_rx.pop() {
            commits.push(Arc::new(commit));
        }
        for commit in commits {
            let id = {
                let mut instances = crate::state::locked_or_poisoned(&state.instances);
                let Some(instance) = instances
                    .get_mut(&work.instance_id)
                    .filter(|i| i.recording().incarnation == work.incarnation)
                else {
                    continue;
                };
                if work
                    .take
                    .as_ref()
                    .is_some_and(|take| take.sample_safe.load(Ordering::Acquire))
                {
                    continue;
                }
                let reserved = work
                    .take
                    .as_ref()
                    .map_or(0, |take| take.sample_id.load(Ordering::Acquire));
                if reserved != 0 {
                    reserved
                } else {
                    let id = instance.next_sample_id;
                    instance.next_sample_id += 1;
                    if let Some(take) = &work.take {
                        take.sample_id.store(id, Ordering::Release);
                    }
                    id
                }
            };
            #[cfg(test)]
            BEFORE_RETIRED_PCM.with(|observer| {
                if let Some(observer) = observer.borrow().as_ref() {
                    observer();
                }
            });
            let mut sample = Some(Arc::new(SampleData::from_stereo(
                commit.left.clone(),
                commit.right.clone(),
                commit.sample_rate,
            )));
            {
                let mut instances = crate::state::locked_or_poisoned(&state.instances);
                if let Some(instance) = instances
                    .get_mut(&work.instance_id)
                    .filter(|i| i.recording().incarnation == work.incarnation)
                {
                    if let std::collections::hash_map::Entry::Vacant(entry) =
                        instance.samples.entry(id)
                    {
                        if let Some(sample) = sample.take() {
                            entry.insert(sample);
                        }
                    }
                    if let Some(take) = &work.take {
                        take.sample_safe.store(true, Ordering::Release);
                    }
                }
            }
            drop(sample);
        }
        if let Some(take) = &work.take {
            emit_take(take);
        }
    }
    work
}
