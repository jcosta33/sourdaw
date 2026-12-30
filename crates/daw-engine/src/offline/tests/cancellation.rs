use super::*;

/// A plugin that tells the test it has processed a block, then waits for
/// the test's word before it returns — so a cancel set by another thread
/// lands at a block the test can name.
struct HandshakePlugin {
    processed: std::sync::mpsc::SyncSender<()>,
    resume: std::sync::mpsc::Receiver<()>,
}

impl crate::plugin_slot::NativePlugin for HandshakePlugin {
    fn process_audio(&mut self, left: &mut [f32], _right: &mut [f32], _num_samples: usize) {
        left.fill(1.0);
        if self.processed.send(()).is_ok() {
            let _ = self.resume.recv();
        }
    }

    fn name(&self) -> &str {
        "handshake"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

/// Mutation: drop the cancel read at the top of `render_blocks`'s loop —
/// the render runs every block and answers `Ok`.
#[test]
fn a_cancel_set_from_another_thread_mid_render_stops_at_the_next_block_boundary() {
    let (processed_tx, processed_rx) = std::sync::mpsc::sync_channel(0);
    let (resume_tx, resume_rx) = std::sync::mpsc::sync_channel(0);
    let control = OfflineRenderControl::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    renderer
        .push(GraphCommand::AddPlugin(
            3,
            Box::new(HandshakePlugin {
                processed: processed_tx,
                resume: resume_rx,
            }),
            None,
        ))
        .expect("the batch should fit");
    renderer
        .push(GraphCommand::SetTransport(playing_transport()))
        .expect("the batch should fit");

    let outcome = std::thread::scope(|scope| {
        let rendering =
            scope.spawn(|| renderer.render_controlled(OFFLINE_BLOCK_FRAMES * 8, &control));
        processed_rx
            .recv()
            .expect("the render processes its first block");
        control.cancel();
        resume_tx
            .send(())
            .expect("the plugin waits inside block one");
        rendering.join().expect("the render thread returns")
    });

    assert_eq!(
        outcome.map(|_| ()),
        Err(OfflineRenderCancelled {
            rendered_frames: OFFLINE_BLOCK_FRAMES
        }),
        "the block in flight finishes, and none after it starts"
    );
    assert_eq!(control.rendered_frames(), OFFLINE_BLOCK_FRAMES);
}

#[test]
fn a_render_cancelled_before_it_starts_renders_nothing() {
    let control = OfflineRenderControl::default();
    control.cancel();
    let mut renderer = OfflineRenderer::new(48_000.0, 4);

    let outcome = renderer.render_controlled(OFFLINE_BLOCK_FRAMES, &control);

    assert_eq!(
        outcome.map(|_| ()),
        Err(OfflineRenderCancelled { rendered_frames: 0 })
    );
}

#[test]
fn an_uncancelled_controlled_render_is_the_plain_render_and_reports_every_frame() {
    let control = OfflineRenderControl::default();
    let render = |controlled: bool| {
        let mut renderer = OfflineRenderer::new(48_000.0, 16);
        for command in clip_and_gain_commands() {
            renderer.push(command).expect("the batch should fit");
        }
        if controlled {
            renderer
                .render_controlled(1500, &control)
                .expect("nothing cancelled it")
        } else {
            renderer.render(1500)
        }
    };

    assert_eq!(render(true), render(false));
    assert_eq!(control.rendered_frames(), 1500);
}

#[test]
fn a_controlled_render_reports_cumulative_frames_from_a_prior_section_base() {
    let control = OfflineRenderControl::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 4);
    control.set_rendered_frames_base(OFFLINE_BLOCK_FRAMES * 3);

    renderer
        .render_controlled(OFFLINE_BLOCK_FRAMES * 2, &control)
        .expect("nothing cancelled it");
    assert_eq!(
        control.rendered_frames(),
        OFFLINE_BLOCK_FRAMES * 5,
        "a completed call adds its blocks to the prior base"
    );

    control.set_rendered_frames_base(OFFLINE_BLOCK_FRAMES * 5);
    control.cancel();
    let outcome = renderer.render_controlled(OFFLINE_BLOCK_FRAMES, &control);
    assert_eq!(
        outcome.map(|_| ()),
        Err(OfflineRenderCancelled {
            rendered_frames: OFFLINE_BLOCK_FRAMES * 5
        }),
        "a cancel reports the prior programme frames, not a zero local count"
    );
    assert_eq!(control.rendered_frames(), OFFLINE_BLOCK_FRAMES * 5);
}
