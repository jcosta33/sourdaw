use super::errors::{
    check_render_id, OfflineRenderError, FINISHED_RENDER_LIMIT, MAX_OFFLINE_RENDERS_IN_FLIGHT,
    PENDING_CANCEL_LIMIT,
};
use crate::state::AppState;
use daw_engine::offline::OfflineRenderControl;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

/// The offline renders in flight — every admitted one, and by the id their
/// caller named the ones that have one — the cancels that arrived before their
/// render did, and the ids that recently finished.
#[derive(Debug, Default)]
pub struct OfflineRenders {
    admitted: Vec<Arc<OfflineRenderControl>>,
    /// Set once quit has cancelled every render: nothing is admitted after.
    closed: bool,
    in_flight: HashMap<String, Arc<OfflineRenderControl>>,
    pending_cancels: VecDeque<String>,
    recently_finished: VecDeque<String>,
}

impl OfflineRenders {
    /// Take one of the [`MAX_OFFLINE_RENDERS_IN_FLIGHT`] slots for a render,
    /// registering it under `render_id` when it has one. Refused by name, with
    /// nothing taken, when every slot is held or the id is in use.
    pub(crate) fn admit(
        &mut self,
        render_id: Option<&str>,
    ) -> Result<Arc<OfflineRenderControl>, OfflineRenderError> {
        if self.closed {
            return Err(OfflineRenderError::Closed);
        }
        if self.admitted.len() >= MAX_OFFLINE_RENDERS_IN_FLIGHT {
            return Err(OfflineRenderError::LimitReached);
        }
        let control = match render_id {
            Some(render_id) => self.begin(render_id)?,
            None => Arc::new(OfflineRenderControl::default()),
        };
        self.admitted.push(Arc::clone(&control));
        Ok(control)
    }

    /// Cancel every admitted render, named or not, and admit none after: what
    /// quit does, so nothing renders on past the plugin drain.
    pub(crate) fn cancel_all(&mut self) {
        self.closed = true;
        for control in &self.admitted {
            control.cancel();
        }
    }

    /// How many renders hold a slot.
    pub(crate) fn admitted_count(&self) -> usize {
        self.admitted.len()
    }

    /// Give back the slot [`Self::admit`] handed `control`, and finish its id.
    pub(crate) fn release(&mut self, control: &Arc<OfflineRenderControl>, render_id: Option<&str>) {
        self.admitted
            .retain(|admitted| !Arc::ptr_eq(admitted, control));
        if let Some(render_id) = render_id {
            self.finish(render_id);
        }
    }

    /// Register a render under `render_id`, cancelled already if its cancel
    /// arrived first. Refused when a render under that id is still in flight:
    /// a cancel could not say which of the two it meant.
    pub(crate) fn begin(
        &mut self,
        render_id: &str,
    ) -> Result<Arc<OfflineRenderControl>, OfflineRenderError> {
        if self.in_flight.contains_key(render_id) {
            return Err(OfflineRenderError::RenderIdInUse {
                render_id: render_id.to_string(),
            });
        }
        self.recently_finished
            .retain(|finished| finished != render_id);
        let control = Arc::new(OfflineRenderControl::default());
        if let Some(position) = self
            .pending_cancels
            .iter()
            .position(|pending| pending == render_id)
        {
            self.pending_cancels.remove(position);
            control.cancel();
        }
        self.in_flight
            .insert(render_id.to_string(), Arc::clone(&control));
        Ok(control)
    }

    /// Cancel the render under `render_id`, or remember the cancel for a
    /// render that has not started. Never an error: a render that already
    /// finished has nothing left to stop, so its late cancel is dropped rather
    /// than kept to cancel the next render that reuses the id.
    pub(crate) fn cancel(&mut self, render_id: &str) {
        if let Some(control) = self.in_flight.get(render_id) {
            control.cancel();
            return;
        }
        if self
            .recently_finished
            .iter()
            .any(|finished| finished == render_id)
        {
            return;
        }
        if self
            .pending_cancels
            .iter()
            .any(|pending| pending == render_id)
        {
            return;
        }
        if self.pending_cancels.len() == PENDING_CANCEL_LIMIT {
            self.pending_cancels.pop_front();
        }
        self.pending_cancels.push_back(render_id.to_string());
    }

    pub(crate) fn finish(&mut self, render_id: &str) {
        self.in_flight.remove(render_id);
        if self.recently_finished.len() == FINISHED_RENDER_LIMIT {
            self.recently_finished.pop_front();
        }
        self.recently_finished.push_back(render_id.to_string());
    }

    #[cfg(test)]
    pub(crate) fn pending_cancel_count(&self) -> usize {
        self.pending_cancels.len()
    }

    #[cfg(test)]
    pub(crate) fn in_flight(&self, render_id: &str) -> Option<Arc<OfflineRenderControl>> {
        self.in_flight.get(render_id).map(Arc::clone)
    }
}

/// One render's hold on its slot and its control: admitted, and registered
/// under its id when it has one, while it runs, and given back however the
/// render ends.
pub(crate) struct InFlightRender<'a> {
    control: Arc<OfflineRenderControl>,
    admission: Option<Admission<'a>>,
}

/// The registry a render was admitted to, and the id it was registered under.
pub(crate) struct Admission<'a> {
    state: &'a AppState,
    render_id: Option<String>,
}

impl<'a> InFlightRender<'a> {
    /// Admit a render, refused by name past [`MAX_OFFLINE_RENDERS_IN_FLIGHT`].
    /// One the caller named can be cancelled by that id.
    pub(crate) fn begin(
        state: &'a AppState,
        render_id: Option<String>,
    ) -> Result<Self, OfflineRenderError> {
        if let Some(render_id) = &render_id {
            check_render_id(render_id)?;
        }
        let control = state
            .offline_renders
            .lock()
            .map_err(OfflineRenderError::lock("offline renders"))?
            .admit(render_id.as_deref())?;
        Ok(Self {
            control,
            admission: Some(Admission { state, render_id }),
        })
    }

    /// A render outside the registry, which takes no slot and nothing can
    /// cancel.
    #[cfg(test)]
    pub(crate) fn uncancellable() -> Self {
        Self {
            control: Arc::new(OfflineRenderControl::default()),
            admission: None,
        }
    }

    pub(crate) fn control(&self) -> &OfflineRenderControl {
        &self.control
    }

    /// The control a closure that outlives this borrow reads the cancel from.
    pub(crate) fn shared_control(&self) -> Arc<OfflineRenderControl> {
        Arc::clone(&self.control)
    }

    /// The refusal a cancelled render answers with, once it has stopped.
    pub(crate) fn cancelled(&self) -> OfflineRenderError {
        OfflineRenderError::Cancelled {
            render_id: self
                .admission
                .as_ref()
                .and_then(|admission| admission.render_id.clone()),
            frames: self.control.rendered_frames(),
        }
    }
}

impl Drop for InFlightRender<'_> {
    fn drop(&mut self) {
        let Some(admission) = self.admission.take() else {
            return;
        };
        let render_id = admission.render_id.as_deref();
        match admission.state.offline_renders.lock() {
            Ok(mut renders) => renders.release(&self.control, render_id),
            Err(poisoned) => poisoned.into_inner().release(&self.control, render_id),
        }
    }
}

/// Cancel the offline render under `render_id`. A cancel before its render
/// starts still cancels it; one for a finished id does nothing.
pub fn cancel_graph_offline(render_id: String, state: &AppState) -> Result<(), String> {
    cancel_render(&render_id, state).map_err(|error| error.to_string())
}

pub(crate) fn cancel_render(render_id: &str, state: &AppState) -> Result<(), OfflineRenderError> {
    check_render_id(render_id)?;
    state
        .offline_renders
        .lock()
        .map_err(OfflineRenderError::lock("offline renders"))?
        .cancel(render_id);
    Ok(())
}

/// Cancel every offline render in flight and refuse every later one: the first
/// step of the quit cascade (`shutdown::shutdown`). A poisoned registry is
/// still cancelled: quit must not leave a render running because another
/// panicked.
pub(crate) fn cancel_every_offline_render(state: &AppState) {
    match state.offline_renders.lock() {
        Ok(mut renders) => renders.cancel_all(),
        Err(poisoned) => poisoned.into_inner().cancel_all(),
    }
}

/// How many offline renders still hold a slot, or `None` while a render holds
/// the registry: the quit cascade polls this rather than wait on a lock a
/// render needs to give its slot back.
pub(crate) fn offline_renders_in_flight(state: &AppState) -> Option<usize> {
    match state.offline_renders.try_lock() {
        Ok(renders) => Some(renders.admitted_count()),
        Err(std::sync::TryLockError::Poisoned(poisoned)) => {
            Some(poisoned.into_inner().admitted_count())
        }
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}
