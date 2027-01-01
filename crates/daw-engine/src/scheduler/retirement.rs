//! Off-callback reclamation safety: destructor panics must not escape a retirement drain.

pub(in crate::scheduler) fn drop_safely<T>(value: T) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| drop(value))).is_err() {
        eprintln!("[Engine] Plugin destructor panicked during retirement");
    }
}
