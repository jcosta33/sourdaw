//! The ordered transaction over one acquired WASAPI output buffer.

use super::clock::{ClockConsumer, StreamContext};
use crate::capture_clock::PresentationTime;
use std::time::Instant;

pub(super) trait BufferTransaction {
    type Error;

    fn acquire(&mut self, frames: u32) -> Result<(), Self::Error>;
    fn clock(&mut self) -> (&mut ClockConsumer, StreamContext);
    fn fill(
        &mut self,
        frames: u32,
        presentation_end: Option<PresentationTime>,
    ) -> Result<(), Self::Error>;
    fn release(&mut self, frames: u32) -> Result<(), Self::Error>;
}

pub(super) fn run_buffer_transaction<T: BufferTransaction>(
    transaction: &mut T,
    frames: u32,
) -> Result<(), T::Error> {
    transaction.acquire(frames)?;
    let (clock, context) = transaction.clock();
    let presentation_end = clock.presentation_end(context, frames, Instant::now());
    transaction.fill(frames, presentation_end)?;
    transaction.release(frames)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::wasapi::clock::{clock_pair, ClockPosition};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;

    struct Hardware {
        clock: ClockConsumer,
        context: StreamContext,
        submitted: Arc<AtomicU64>,
        completed: mpsc::Sender<Vec<f32>>,
        samples: Vec<f32>,
        acquired: bool,
    }

    impl BufferTransaction for Hardware {
        type Error = ();

        fn acquire(&mut self, frames: u32) -> Result<(), Self::Error> {
            assert_eq!(frames, 480);
            self.acquired = true;
            Ok(())
        }

        fn clock(&mut self) -> (&mut ClockConsumer, StreamContext) {
            (&mut self.clock, self.context)
        }

        fn fill(&mut self, frames: u32, date: Option<PresentationTime>) -> Result<(), Self::Error> {
            assert!(self.acquired);
            assert_eq!(frames, 480);
            assert!(date.is_none());
            self.samples.extend_from_slice(&[0.25, -0.5]);
            Ok(())
        }

        fn release(&mut self, frames: u32) -> Result<(), Self::Error> {
            assert_eq!(frames, 480);
            self.submitted
                .fetch_add(u64::from(frames), Ordering::Release);
            self.completed.send(self.samples.clone()).unwrap();
            Ok(())
        }
    }

    #[test]
    fn blocked_optional_clock_does_not_hold_the_render_buffer_deadline() {
        let context = StreamContext {
            epoch: 7,
            exclusive: false,
            sample_rate: 48_000,
            buffer_frames: 480,
        };
        let submitted = Arc::new(AtomicU64::new(480));
        let (mut producer, clock) = clock_pair(context, Arc::clone(&submitted));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (gate_tx, gate_rx) = mpsc::channel();
        let provider = thread::spawn(move || {
            producer.sample(|| {
                entered_tx.send(()).unwrap();
                gate_rx.recv().unwrap();
                Some(ClockPosition {
                    position: 50_000,
                    frequency: 10_000_000,
                })
            });
        });
        entered_rx.recv().unwrap();
        let (completed_tx, completed_rx) = mpsc::channel();
        let render_submitted = Arc::clone(&submitted);
        let render = thread::spawn(move || {
            let mut hardware = Hardware {
                clock,
                context,
                submitted: render_submitted,
                completed: completed_tx,
                samples: Vec::new(),
                acquired: false,
            };
            run_buffer_transaction(&mut hardware, 480).unwrap();
            hardware
        });
        // Watchdog only: always open the gate and join before asserting.
        let completed_before_gate = completed_rx.recv_timeout(Duration::from_secs(1));
        // Advance beyond the permitted observation window while the provider
        // is held, so its late completion cannot date a later callback.
        submitted.store(1_441, Ordering::Release);
        let mut reopened = context;
        reopened.epoch += 1;
        let replacement_submitted = Arc::new(AtomicU64::new(480));
        let (_replacement_producer, mut replacement_consumer) =
            clock_pair(reopened, replacement_submitted);
        gate_tx.send(()).unwrap();
        provider.join().unwrap();
        let mut hardware = render.join().unwrap();
        assert_eq!(completed_before_gate.unwrap(), [0.25, -0.5]);
        assert!(hardware
            .clock
            .presentation_end(context, 480, Instant::now())
            .is_none());
        assert!(hardware
            .clock
            .presentation_end(reopened, 480, Instant::now())
            .is_none());
        assert!(replacement_consumer
            .presentation_end(reopened, 480, Instant::now())
            .is_none());
    }
}
