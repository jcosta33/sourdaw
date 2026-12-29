//! One retained sectioned offline render: the renderer, its offline plugin
//! instances and the fixed section buffers, owned by a dedicated worker
//! thread for the whole programme.
//!
//! Every section of one render runs on the same thread. A hosted plugin's
//! processing state and its final `stop_processing`/`setProcessing(false)` are
//! bound to the thread that processed its blocks, and an N-API command may be
//! dispatched to any libuv worker — so the session never renders a section on
//! the command's own worker. The worker owns the `OfflineRenderer` and
//! `OfflinePluginInstances`, renders each requested section in order, and
//! drops them on its own thread when the programme finishes, fails or is
//! cancelled.
//!
//! The registry lock is never held while a section renders or while plugin
//! instances release. The worker takes it only to remove its own session
//! entry; the caller that pulls takes it only to clone the session handle.

use super::offline::renderer::verify_offline_render;
use super::OFFLINE_SECTION_FRAMES;
#[cfg(test)]
use crate::commands::offline_plugins::RetainedSectionMemory;
use crate::commands::offline_plugins::{
    InFlightRender, OfflinePluginInstances, OfflineRenderSessionHandle,
    OfflineRenderSessionRequest, OfflineRenders,
};
use daw_engine::offline::OfflineRenderer;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

/// The programme state one retained session owns. Field order is drop order
/// and load bearing: the renderer (which holds the scheduler's clone of every
/// hosted slot) drops before the plugin instances release their runtimes, and
/// [`Self::drop`] leaves processing state while both are still alive.
pub(crate) struct SectionedOfflineRender {
    renderer: OfflineRenderer,
    plugins: OfflinePluginInstances,
    render: InFlightRender,
    /// Raw frames still to render: the requested output plus the compensation
    /// head not yet consumed.
    raw_remaining: usize,
    /// Raw frames rendered by prior sections, the base reported for the next.
    raw_rendered: usize,
    /// Requested output frames not yet returned.
    output_remaining: usize,
    /// Master compensation head still to drop from the front of the raw span.
    head_remaining: usize,
    /// The requested programme length, kept for the retained-memory report.
    #[cfg(test)]
    programme_frames: usize,
    left: Vec<f32>,
    right: Vec<f32>,
    last_reply_capacity_bytes: usize,
    /// Whether the instances have already left their processing state. The
    /// programme ends by leaving it explicitly, so the final block check runs
    /// after every block is seen; every other way out leaves it on drop.
    processing_left: bool,
}

impl Drop for SectionedOfflineRender {
    fn drop(&mut self) {
        // On every way out — the final section, a cancel, a plugin refusal, a
        // panic on this worker — the instances leave their processing state
        // on the thread that processed their blocks, before the renderer and
        // then the instances drop.
        self.leave_processing();
    }
}

impl SectionedOfflineRender {
    pub(crate) fn new(
        renderer: OfflineRenderer,
        plugins: OfflinePluginInstances,
        render: InFlightRender,
        frames: usize,
        head_frames: usize,
    ) -> Self {
        Self {
            renderer,
            plugins,
            render,
            raw_remaining: frames + head_frames,
            raw_rendered: 0,
            output_remaining: frames,
            head_remaining: head_frames,
            #[cfg(test)]
            programme_frames: frames,
            left: vec![0.0; OFFLINE_SECTION_FRAMES],
            right: vec![0.0; OFFLINE_SECTION_FRAMES],
            last_reply_capacity_bytes: 0,
            processing_left: false,
        }
    }

    /// Leave every instance's processing state once, on this worker. The
    /// plugin contract asks for the final block check to run after this, so
    /// only the final section calls it ahead of its drop; every other way out
    /// reaches it through [`Drop`], which is idempotent in this flag.
    fn leave_processing(&mut self) {
        if self.processing_left {
            return;
        }
        self.plugins.leave_processing();
        self.processing_left = true;
    }

    /// Render the next bounded section and answer its interleaved stereo f32
    /// LE bytes. Answers `true` when the programme is over and the worker must
    /// drop this session.
    fn pull(&mut self, reply: mpsc::SyncSender<Result<Vec<u8>, String>>) -> bool {
        if self.render.control().is_cancelled() {
            let _ = reply.send(Err(self.render.cancelled().to_string()));
            return true;
        }
        if self.raw_remaining == 0 {
            let _ = reply.send(Ok(Vec::new()));
            return true;
        }
        let raw_frames = OFFLINE_SECTION_FRAMES.min(self.raw_remaining);
        // The scheduler sums each strip into the caller's pair; it does not
        // overwrite it. These buffers are reused section after section, so the
        // exact span about to render must start at silence or the previous
        // section's audio is added to this one.
        self.left[..raw_frames].fill(0.0);
        self.right[..raw_frames].fill(0.0);
        self.render
            .control()
            .set_rendered_frames_base(self.raw_rendered);
        let outcome = self.renderer.render_controlled_into(
            &mut self.left[..raw_frames],
            &mut self.right[..raw_frames],
            self.render.control(),
        );
        if outcome.is_err() {
            let _ = reply.send(Err(self.render.cancelled().to_string()));
            return true;
        }

        self.raw_remaining -= raw_frames;
        self.raw_rendered += raw_frames;
        let skipped = self.head_remaining.min(raw_frames);
        self.head_remaining -= skipped;
        let output_frames = raw_frames - skipped;
        self.output_remaining -= output_frames;

        let mut bytes = Vec::with_capacity(output_frames * 2 * 4);
        for index in skipped..raw_frames {
            bytes.extend_from_slice(&self.left[index].to_le_bytes());
            bytes.extend_from_slice(&self.right[index].to_le_bytes());
        }
        self.last_reply_capacity_bytes = bytes.capacity();

        let done = self.raw_remaining == 0;
        if done {
            // The programme is over: leave processing, then read the final
            // block latches, exactly as the one-shot render does. A refusal
            // here withholds the last section so the export fails rather than
            // completing with a hole.
            self.leave_processing();
            if let Err(refusal) = verify_offline_render(&self.renderer, Some(&self.plugins)) {
                let _ = reply.send(Err(refusal.to_string()));
                return true;
            }
        }
        let _ = reply.send(Ok(bytes));
        done
    }

    #[cfg(test)]
    fn retained_memory(&self) -> RetainedSectionMemory {
        RetainedSectionMemory {
            section_planar_frames: self.left.len().max(self.right.len()),
            section_planar_bytes: (self.left.capacity() + self.right.capacity())
                * std::mem::size_of::<f32>(),
            last_reply_capacity_bytes: self.last_reply_capacity_bytes,
            programme_frames: self.programme_frames,
        }
    }
}

/// Removes the registry entry before the worker drops its renderer and plugin
/// instances, and again on an unwinding panic so a panicked worker never
/// leaves a dangling session a later pull could reach.
struct SessionCleanup {
    renders: Arc<Mutex<OfflineRenders>>,
    render_id: String,
    handle: Arc<OfflineRenderSessionHandle>,
}

impl SessionCleanup {
    fn remove(&mut self) {
        match self.renders.lock() {
            Ok(mut renders) => renders.remove_session(&self.render_id, &self.handle),
            Err(poisoned) => poisoned
                .into_inner()
                .remove_session(&self.render_id, &self.handle),
        }
    }
}

impl Drop for SessionCleanup {
    fn drop(&mut self) {
        self.remove();
    }
}

/// Start the dedicated render worker for one retained session.
pub(crate) fn spawn_sectioned_render(
    core: SectionedOfflineRender,
    render_id: String,
    handle: Arc<OfflineRenderSessionHandle>,
    queued: mpsc::Receiver<OfflineRenderSessionRequest>,
    renders: Arc<Mutex<OfflineRenders>>,
) -> std::io::Result<JoinHandle<()>> {
    std::thread::Builder::new()
        .name(format!("offline-render-{render_id}"))
        .spawn(move || {
            let mut cleanup = SessionCleanup {
                renders,
                render_id,
                handle,
            };
            let mut core = Some(core);
            loop {
                match queued.recv() {
                    Ok(OfflineRenderSessionRequest::Pull { reply }) => {
                        let Some(session) = core.as_mut() else {
                            break;
                        };
                        if session.pull(reply) {
                            break;
                        }
                    }
                    Ok(OfflineRenderSessionRequest::Cancel) => break,
                    #[cfg(test)]
                    Ok(OfflineRenderSessionRequest::RetainedMemory { reply }) => {
                        if let Some(session) = core.as_ref() {
                            let _ = reply.send(session.retained_memory());
                        }
                    }
                    Err(_) => break,
                }
            }
            // Removing the entry while the admission still holds the id means
            // a new begin cannot insert a session under this id until this
            // worker's core has dropped and released its admission.
            cleanup.remove();
            drop(core);
        })
}
