use super::errors::{
    check_render_id, OfflineRenderError, FINISHED_RENDER_LIMIT, MAX_OFFLINE_RENDERS_IN_FLIGHT,
    PENDING_CANCEL_LIMIT,
};
use crate::state::AppState;
use daw_engine::offline::OfflineRenderControl;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

/// One bounded section pull queued for a session's render worker.
pub(crate) enum OfflineRenderSessionRequest {
    Pull {
        reply: mpsc::SyncSender<Result<Vec<u8>, String>>,
    },
    /// Test-only report of the session's retained render buffers, so a memory
    /// test can prove they stay bounded by the fixed section.
    #[cfg(test)]
    RetainedMemory {
        reply: mpsc::SyncSender<RetainedSectionMemory>,
    },
    /// Stop an idle worker and drop its renderer and plugin instances without
    /// waiting for another pull.
    Cancel,
}

/// The control side of one retained sectioned render: the cancel control and
/// the request channel its dedicated render worker reads. The registry map
/// holds this handle; the worker owns the renderer, plugin instances and the
/// fixed section buffers, and renders every section on its own thread.
#[derive(Debug)]
pub(crate) struct OfflineRenderSessionHandle {
    control: Arc<OfflineRenderControl>,
    requests: mpsc::Sender<OfflineRenderSessionRequest>,
    pulling: AtomicBool,
}

impl OfflineRenderSessionHandle {
    pub(crate) fn new(
        control: Arc<OfflineRenderControl>,
    ) -> (Self, mpsc::Receiver<OfflineRenderSessionRequest>) {
        let (requests, queued) = mpsc::channel();
        (
            Self {
                control,
                requests,
                pulling: AtomicBool::new(false),
            },
            queued,
        )
    }

    pub(crate) fn control(&self) -> &Arc<OfflineRenderControl> {
        &self.control
    }

    /// Claim the one in-flight pull a session admits. A second concurrent pull
    /// is refused before it reaches the worker: sections are sequential.
    pub(crate) fn begin_pull(&self, render_id: &str) -> Result<(), OfflineRenderError> {
        self.pulling
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| OfflineRenderError::SessionBusy {
                render_id: render_id.to_string(),
            })
    }

    pub(crate) fn end_pull(&self) {
        self.pulling.store(false, Ordering::Release);
    }

    pub(crate) fn request_cancel(&self) {
        let _ = self.requests.send(OfflineRenderSessionRequest::Cancel);
    }

    pub(crate) fn request_pull(
        &self,
        reply: mpsc::SyncSender<Result<Vec<u8>, String>>,
    ) -> Result<(), ()> {
        self.requests
            .send(OfflineRenderSessionRequest::Pull { reply })
            .map_err(|_| ())
    }

    #[cfg(test)]
    pub(crate) fn request_retained_memory(
        &self,
        reply: mpsc::SyncSender<RetainedSectionMemory>,
    ) -> Result<(), ()> {
        self.requests
            .send(OfflineRenderSessionRequest::RetainedMemory { reply })
            .map_err(|_| ())
    }
}

/// What a sectioned session holds of the render itself: the fixed planar
/// section buffers and the reply capacity of the last section, never a
/// whole-programme span.
#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct RetainedSectionMemory {
    pub(crate) section_planar_frames: usize,
    pub(crate) section_planar_bytes: usize,
    pub(crate) last_reply_capacity_bytes: usize,
    pub(crate) programme_frames: usize,
}

/// The offline renders in flight — every admitted one, and by the id their
/// caller named the ones that have one — the cancels that arrived before their
/// render did, and the ids that recently finished.
#[derive(Debug, Default)]
pub struct OfflineRenders {
    admitted: Vec<Arc<OfflineRenderControl>>,
    /// Set once quit has cancelled every render: nothing is admitted after.
    closed: bool,
    in_flight: HashMap<String, Arc<OfflineRenderControl>>,
    /// Retained sectioned renders, by the render id their worker was admitted
    /// under. The map holds only the control side; the worker owns the
    /// renderer and its plugin instances.
    sessions: HashMap<String, Arc<OfflineRenderSessionHandle>>,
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
        self.cancel_sessions();
    }

    /// Cancel the retained sectioned sessions, and only them: a renderer
    /// replacement loses every render id the old renderer held, so its idle
    /// workers must be woken to release their renderers, plugins and admission
    /// slots. Admission stays open — this is not quit's `cancel_all`, whose
    /// closed gate must remain exactly its own.
    pub(crate) fn cancel_sessions(&mut self) {
        for session in self.sessions.values() {
            session.control.cancel();
            session.request_cancel();
        }
    }

    /// Register the control side of a retained sectioned render. Admission
    /// already refused a duplicate id, so the map never replaces a live
    /// session.
    pub(crate) fn add_session(
        &mut self,
        render_id: String,
        handle: Arc<OfflineRenderSessionHandle>,
    ) {
        self.sessions.insert(render_id, handle);
    }

    /// The session under `render_id`, cloned out so no render or pull holds
    /// the registry across its work.
    pub(crate) fn session(&self, render_id: &str) -> Option<Arc<OfflineRenderSessionHandle>> {
        self.sessions.get(render_id).map(Arc::clone)
    }

    /// Remove the session under `render_id` if it is still `handle`: a worker
    /// that finished after a cancel replaced it removes nothing.
    pub(crate) fn remove_session(
        &mut self,
        render_id: &str,
        handle: &Arc<OfflineRenderSessionHandle>,
    ) {
        let matches = self
            .sessions
            .get(render_id)
            .is_some_and(|live| Arc::ptr_eq(live, handle));
        if matches {
            self.sessions.remove(render_id);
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
        }
        if let Some(session) = self.sessions.get(render_id) {
            session.control.cancel();
            session.request_cancel();
        }
        if self.in_flight.contains_key(render_id) {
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

    #[cfg(test)]
    pub(crate) fn holds_no_sessions_or_in_flight(&self) -> bool {
        self.sessions.is_empty() && self.in_flight.is_empty()
    }
}

/// One render's hold on its slot and its control: admitted, and registered
/// under its id when it has one, while it runs, and given back however the
/// render ends.
pub(crate) struct InFlightRender {
    control: Arc<OfflineRenderControl>,
    admission: Option<Admission>,
}

/// The registry a render was admitted to, and the id it was registered under.
pub(crate) struct Admission {
    renders: Arc<Mutex<OfflineRenders>>,
    render_id: Option<String>,
}

impl InFlightRender {
    /// Admit a render, refused by name past [`MAX_OFFLINE_RENDERS_IN_FLIGHT`].
    /// One the caller named can be cancelled by that id.
    pub(crate) fn begin(
        state: &AppState,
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
            admission: Some(Admission {
                renders: Arc::clone(&state.offline_renders),
                render_id,
            }),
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

impl Drop for InFlightRender {
    fn drop(&mut self) {
        let Some(admission) = self.admission.take() else {
            return;
        };
        let render_id = admission.render_id.as_deref();
        match admission.renders.lock() {
            Ok(mut renders) => renders.release(&self.control, render_id),
            Err(poisoned) => poisoned.into_inner().release(&self.control, render_id),
        };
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
