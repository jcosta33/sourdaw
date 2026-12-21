use super::super::capture::{
    capture_ring, cpal_runtime_failure_callback, drain_capture_ring,
    finish_capture_after_stream_status, NO_CAPTURE_FAILURE,
};
use super::super::errors::CaptureError;
use super::super::sensitive::{
    take_erased_capture_slot_bits, SensitiveCaptureBuffer, SensitiveCaptureSlots,
};
use super::support::*;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::{cell::Cell, rc::Rc};

/// Pins the OS audio thread's whole share of the capture path — the data
/// callback body and the ring push it calls — then drives that path in
/// sequence: alternating pushes and drains deliver every sample in order,
/// the drain stops at the capture bound, and the ring then refuses what no
/// longer fits instead of waiting or growing.
#[test]
fn the_pinned_capture_path_never_locks_and_never_grows_past_the_capture_bound() {
    // A Windows checkout may end the source's lines with CRLF.
    let source = super::support::SPEECH_SOURCE.replace("\r\n", "\n");
    let record_mic = source
        .split_once("fn record_mic(")
        .expect("record_mic must exist")
        .1
        .split_once("fn finish_capture_after_stream_status(")
        .expect("record_mic must end before capture finalization")
        .0;
    let data_callback = record_mic
        .split_once(".build_input_stream(")
        .expect("record_mic must build an input stream")
        .1
        .split_once("cpal_runtime_failure_callback")
        .expect("the data callback must precede the error callback")
        .0;
    assert_eq!(
            data_callback.trim(),
            "config.into(),\n            move |data: &[f32], _: &cpal::InputCallbackInfo| {\n                captured_tx.push_partial(data);\n            },"
        );

    let ring_push = source
        .split_once("fn push_partial(")
        .expect("push_partial must exist")
        .1
        .split_once("impl CaptureConsumer {")
        .expect("push_partial must end before the consumer half")
        .0;
    for forbidden in ["Mutex", "try_lock", "lock", "extend_from_slice"] {
        assert!(
            !ring_push.contains(forbidden),
            "the ring push must not mention {forbidden}"
        );
    }

    const BOUND: usize = 4;
    let (mut captured_tx, mut captured_rx) = capture_ring(BOUND);
    let mut buffer = SensitiveCaptureBuffer(Vec::with_capacity(BOUND));
    let slots = buffer.0.as_ptr();

    assert_eq!(captured_tx.push_partial(&[0.1, 0.2]), 2);
    drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
    assert_eq!(captured_tx.push_partial(&[0.3, 0.4]), 2);
    drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
    assert_eq!(buffer.0, vec![0.1, 0.2, 0.3, 0.4]);

    // With the bound reached the drain stops taking samples, the ring
    // fills, and the callback is refused rather than waiting or growing.
    assert_eq!(captured_tx.push_partial(&[0.5, 0.6]), 2);
    drain_capture_ring(&mut captured_rx, &mut buffer, BOUND);
    assert_eq!(captured_tx.push_partial(&[0.7, 0.8, 0.9]), 2);
    assert_eq!(captured_tx.push_partial(&[1.0]), 0);
    assert_eq!(buffer.0, vec![0.1, 0.2, 0.3, 0.4]);
    assert!(
        std::ptr::eq(buffer.0.as_ptr(), slots),
        "the capture buffer must never reallocate"
    );
}

/// A capture ring holds a whole dictation session. Returning those slots
/// to the allocator without overwriting them would leave the recording
/// readable in released memory, so the storage erases on every exit path,
/// unwind included.
#[test]
fn the_capture_ring_erases_its_slots_before_they_are_freed() {
    let erased = Rc::new(Cell::new(false));
    {
        let _slots = SensitiveCaptureSlots(EraseSlotsProbe(Rc::clone(&erased)));
    }
    assert!(erased.get());

    let unwound = Rc::new(Cell::new(false));
    let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _slots = SensitiveCaptureSlots(EraseSlotsProbe(Rc::clone(&unwound)));
        panic!("forced capture ring unwind");
    }));
    assert!(unwind.is_err());
    assert!(unwound.get());

    // Erasure covers every slot the callback could have written, not only
    // the ones the drain had yet to take. The view is filled by
    // `SensitiveCaptureSlots`' Drop, so a ring that stored a bare box
    // would leave this empty.
    let _ = take_erased_capture_slot_bits();
    let (mut producer, mut consumer) = capture_ring(4);
    assert_eq!(producer.push_partial(&[0.1, -0.2, 0.3, 0.4]), 4);
    let mut drained = Vec::new();
    consumer.drain_into(&mut drained, 2);
    assert_eq!(drained, vec![0.1, -0.2]);
    assert!(producer
        .0
        .slots()
        .iter()
        .all(|slot| slot.load(Ordering::SeqCst) != 0));
    drop(producer);
    drop(consumer);
    assert_eq!(take_erased_capture_slot_bits(), vec![0, 0, 0, 0]);
}

#[test]
fn cpal_runtime_error_rejects_before_capture_sample_extraction() {
    let stream_failed = Arc::new(AtomicBool::new(false));
    let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));
    let mut error_callback =
        cpal_runtime_failure_callback(Arc::clone(&stream_failed), Arc::clone(&failure_code));
    error_callback(cpal::Error::with_message(
        cpal::ErrorKind::DeviceNotAvailable,
        "disconnected",
    ));
    // A later error is a consequence of the first, so the reported kind
    // stays the one that broke the stream.
    error_callback(cpal::Error::new(cpal::ErrorKind::Xrun));
    let result = finish_capture_after_stream_status(
        SensitiveCaptureBuffer(vec![0.2, -0.3]),
        &stream_failed,
        &failure_code,
    );

    assert!(matches!(
        result,
        Err(CaptureError::StreamFailed(Some(
            cpal::ErrorKind::DeviceNotAvailable
        )))
    ));
    assert_eq!(
        result.map_err(|error| error.to_string()),
        Err(format!(
            "Microphone stream failed: {}",
            cpal::ErrorKind::DeviceNotAvailable
        ))
    );
}

/// A stream that dies after `play()` delivers no block at all, so the
/// capture is empty. Reporting that as a successful empty recording would
/// hand the worker silence to transcribe and resolve the session as
/// though the microphone had worked.
#[test]
fn a_stream_that_dies_after_play_surfaces_as_an_error_not_an_empty_capture() {
    // The assertions below drive the helpers directly, so this pin is
    // what binds them to `record_mic`: a build that dropped either call
    // would return Ok([]) for a dead stream while the helpers stayed
    // green.
    let source = super::support::SPEECH_SOURCE;
    let record_mic = source
        .split_once("fn record_mic(")
        .expect("record_mic must exist")
        .1
        .split_once("fn finish_capture_after_stream_status(")
        .expect("record_mic must end before capture finalization")
        .0;
    assert!(
        record_mic.contains(
            "cpal_runtime_failure_callback(stream_failed.clone(), failure_code.clone()),"
        ),
        "record_mic must register the failure callback that sets these atomics"
    );
    assert!(
        record_mic
            .contains("finish_capture_after_stream_status(buffer, &stream_failed, &failure_code)?"),
        "record_mic must finish the capture through the helper that reads them"
    );

    let stream_failed = Arc::new(AtomicBool::new(false));
    let failure_code = Arc::new(AtomicU8::new(NO_CAPTURE_FAILURE));

    // Without a failure an empty capture is a legitimate empty result.
    assert_eq!(
        finish_capture_after_stream_status(
            SensitiveCaptureBuffer(Vec::new()),
            &stream_failed,
            &failure_code,
        )
        .map_err(|error| error.to_string()),
        Ok(Vec::new())
    );

    let mut error_callback =
        cpal_runtime_failure_callback(Arc::clone(&stream_failed), Arc::clone(&failure_code));
    error_callback(cpal::Error::new(cpal::ErrorKind::StreamInvalidated));

    assert_eq!(
        finish_capture_after_stream_status(
            SensitiveCaptureBuffer(Vec::new()),
            &stream_failed,
            &failure_code,
        )
        .map_err(|error| error.to_string()),
        Err(format!(
            "Microphone stream failed: {}",
            cpal::ErrorKind::StreamInvalidated
        ))
    );

    // A kind the table does not name still fails the capture.
    let unnamed_code = AtomicU8::new(u8::MAX);
    let unnamed = finish_capture_after_stream_status(
        SensitiveCaptureBuffer(Vec::new()),
        &stream_failed,
        &unnamed_code,
    );
    assert!(matches!(unnamed, Err(CaptureError::StreamFailed(None))));
    assert_eq!(
        unnamed.map_err(|error| error.to_string()),
        Err("Microphone stream failed.".to_string())
    );
}
