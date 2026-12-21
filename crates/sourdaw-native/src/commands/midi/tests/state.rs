use super::super::state::{CloseMidiConnection, MidiConnectionSlot};
use std::sync::Arc;
use std::sync::Mutex;

#[derive(Debug)]
struct OracleConnection {
    id: usize,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl OracleConnection {
    fn new(id: usize) -> (Self, Arc<std::sync::atomic::AtomicBool>) {
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        (
            Self {
                id,
                closed: Arc::clone(&closed),
            },
            closed,
        )
    }
}

impl CloseMidiConnection for OracleConnection {
    fn close_connection(self) {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

#[test]
fn old_open_settling_after_close_slot_closes_its_connection_and_leaves_slot_empty() {
    let slot = Mutex::new(MidiConnectionSlot::<OracleConnection>::default());
    let (conn_1, closed_1) = OracleConnection::new(1);

    let gen_1 = MidiConnectionSlot::begin_open(&slot).expect("begin_open succeeds");
    assert!(!MidiConnectionSlot::close_slot(&slot).expect("close_slot succeeds"));

    let err = MidiConnectionSlot::finish_open(&slot, gen_1, conn_1)
        .expect_err("stale open must fail after close_slot");
    assert!(err.contains("superseded"));
    assert!(closed_1.load(std::sync::atomic::Ordering::SeqCst));
    assert!(slot.lock().expect("lock").connection.is_none());
}

#[test]
fn old_open_settling_after_successor_open_closes_only_stale_connection_and_preserves_successor() {
    let slot = Mutex::new(MidiConnectionSlot::<OracleConnection>::default());
    let (conn_1, closed_1) = OracleConnection::new(1);
    let (conn_2, closed_2) = OracleConnection::new(2);

    let gen_1 = MidiConnectionSlot::begin_open(&slot).expect("begin_open 1");
    let gen_2 = MidiConnectionSlot::begin_open(&slot).expect("begin_open 2");
    MidiConnectionSlot::finish_open(&slot, gen_2, conn_2).expect("successor finish_open");

    let err = MidiConnectionSlot::finish_open(&slot, gen_1, conn_1)
        .expect_err("stale finish_open must be rejected");
    assert!(err.contains("superseded"));
    assert!(closed_1.load(std::sync::atomic::Ordering::SeqCst));
    assert!(!closed_2.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(
        slot.lock()
            .expect("lock")
            .connection
            .as_ref()
            .map(|conn| conn.id),
        Some(2)
    );
}

#[test]
fn concurrent_stale_open_retires_safely_against_close_slot_and_successor_open() {
    use std::sync::atomic::Ordering;
    use std::sync::Barrier;

    // Part 1: stale open racing with close_slot
    let slot = Arc::new(Mutex::new(MidiConnectionSlot::<OracleConnection>::default()));
    let barrier_a1 = Arc::new(Barrier::new(2));
    let barrier_a2 = Arc::new(Barrier::new(2));
    let (conn_1, closed_1) = OracleConnection::new(1);

    let slot_bg = Arc::clone(&slot);
    let b1 = Arc::clone(&barrier_a1);
    let b2 = Arc::clone(&barrier_a2);
    let handle = std::thread::spawn(move || {
        let gen_1 = MidiConnectionSlot::begin_open(&slot_bg).expect("begin_open 1");
        b1.wait();
        b2.wait();
        MidiConnectionSlot::finish_open(&slot_bg, gen_1, conn_1)
    });

    barrier_a1.wait();
    assert!(!MidiConnectionSlot::close_slot(&slot).expect("close_slot"));
    barrier_a2.wait();

    let err = handle
        .join()
        .expect("thread join")
        .expect_err("stale open must fail after close_slot");
    assert!(err.contains("superseded"));
    assert!(closed_1.load(Ordering::SeqCst));
    assert!(slot.lock().expect("lock").connection.is_none());

    // Part 2: stale open racing with successor open
    let barrier_b1 = Arc::new(Barrier::new(2));
    let barrier_b2 = Arc::new(Barrier::new(2));
    let (conn_stale, closed_stale) = OracleConnection::new(10);
    let (conn_succ, closed_succ) = OracleConnection::new(20);

    let slot_bg = Arc::clone(&slot);
    let b1 = Arc::clone(&barrier_b1);
    let b2 = Arc::clone(&barrier_b2);
    let handle = std::thread::spawn(move || {
        let gen_stale = MidiConnectionSlot::begin_open(&slot_bg).expect("begin_open stale");
        b1.wait();
        b2.wait();
        MidiConnectionSlot::finish_open(&slot_bg, gen_stale, conn_stale)
    });

    barrier_b1.wait();
    let gen_succ = MidiConnectionSlot::begin_open(&slot).expect("begin_open successor");
    MidiConnectionSlot::finish_open(&slot, gen_succ, conn_succ).expect("finish_open successor");
    barrier_b2.wait();

    let err = handle
        .join()
        .expect("thread join")
        .expect_err("stale open must fail after successor");
    assert!(err.contains("superseded"));
    assert!(closed_stale.load(Ordering::SeqCst));
    assert!(!closed_succ.load(Ordering::SeqCst));
    assert_eq!(
        slot.lock()
            .expect("lock")
            .connection
            .as_ref()
            .map(|conn| conn.id),
        Some(20)
    );
}
