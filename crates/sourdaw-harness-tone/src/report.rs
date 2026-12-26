//! What the harness tells the packaged smoke, one line on stderr at a time.

use std::ffi::OsString;
use std::io::Write;

/// The variables the packaged smoke asks about. The output reaches public CI
/// logs, so nothing else of the environment is ever printed.
const REPORTED_VARIABLES: [&str; 6] = [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_SESSION_TYPE",
    "XDG_RUNTIME_DIR",
    "APPDIR",
    "APPIMAGE",
];

/// One line on stderr. A failed write is ignored: `eprintln!` would panic,
/// and this is called under `extern "C"`.
///
/// Written in one piece because stderr is unbuffered and other writers share
/// the pipe; the leading newline ends any line they left unfinished.
#[cfg(target_os = "linux")]
pub(crate) fn report(line: std::fmt::Arguments<'_>) {
    write(&message(line));
}

/// One line for each reported variable this process has. Another process may
/// load the plugin into the same log, so each line names its own.
pub(crate) fn report_process_environment() {
    let pid = std::process::id();
    for message in environment_messages(pid, |name| std::env::var_os(name)) {
        write(&message);
    }
}

fn write(message: &str) {
    let _ = std::io::stderr().write_all(message.as_bytes());
}

fn message(line: std::fmt::Arguments<'_>) -> String {
    format!("\n[harness-tone] {line}\n")
}

/// `harnessEnvironment` in `scripts/packagedHarnessPlugin.ts` parses these.
fn environment_messages(pid: u32, value_of: impl Fn(&str) -> Option<OsString>) -> Vec<String> {
    REPORTED_VARIABLES
        .iter()
        .filter_map(|name| {
            let value = value_of(name)?;
            let value = value.to_string_lossy();
            Some(message(format_args!("process {pid} has {name}={value}")))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `harnessEnvironment` in `scripts/packagedHarnessPlugin.ts` parses these
    /// exact bytes, and `scripts/__tests__/linuxAppImageSmoke.spec.ts` feeds
    /// it the same shape.
    #[test]
    fn each_set_variable_is_one_line_naming_the_process() {
        let messages = environment_messages(4321, |name| match name {
            "WAYLAND_DISPLAY" => Some(OsString::from("sourdaw-smoke")),
            "APPIMAGE" => Some(OsString::from("/tmp/sourdaw package/Sourdaw.AppImage")),
            _ => None,
        });

        assert_eq!(
            messages,
            [
                "\n[harness-tone] process 4321 has WAYLAND_DISPLAY=sourdaw-smoke\n",
                "\n[harness-tone] process 4321 has APPIMAGE=/tmp/sourdaw package/Sourdaw.AppImage\n",
            ]
        );
    }

    #[test]
    fn only_the_listed_variables_are_ever_read() {
        let messages = environment_messages(7, |name| Some(OsString::from(name.len().to_string())));

        assert_eq!(
            messages,
            [
                "\n[harness-tone] process 7 has DISPLAY=7\n",
                "\n[harness-tone] process 7 has WAYLAND_DISPLAY=15\n",
                "\n[harness-tone] process 7 has XDG_SESSION_TYPE=16\n",
                "\n[harness-tone] process 7 has XDG_RUNTIME_DIR=15\n",
                "\n[harness-tone] process 7 has APPDIR=6\n",
                "\n[harness-tone] process 7 has APPIMAGE=8\n",
            ]
        );
    }
}
