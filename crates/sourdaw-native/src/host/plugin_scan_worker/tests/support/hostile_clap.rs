//! The compiled hostile CLAP fixture the worker isolation tests spawn.

use super::*;

pub(in crate::host::plugin_scan_worker) struct HostileClapFixture {
    pub(in crate::host::plugin_scan_worker) root: PathBuf,
    pub(in crate::host::plugin_scan_worker) plugin_path: PathBuf,
}

impl Drop for HostileClapFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub(in crate::host::plugin_scan_worker) fn compiled_hostile_clap_bytes() -> &'static [u8] {
    static BYTES: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    BYTES.get_or_init(|| {
            let root =
                std::env::temp_dir().join(format!("sourdaw-hostile-clap-build-{}", std::process::id()));
            let source_path = root.join("hostile_clap.rs");
            let plugin_path = root.join("hostile.clap");
            let _cleanup = HostileClapFixture {
                root: root.clone(),
                plugin_path: plugin_path.clone(),
            };
            fs::create_dir_all(&root).expect("hostile CLAP build directory should be created");
            fs::write(
                &source_path,
                r#"use std::ffi::{c_char,c_void};
#[repr(C)] struct Version{major:u32,minor:u32,revision:u32}
#[repr(C)] struct Entry{version:Version,init:Option<unsafe extern "C" fn(*const c_char)->bool>,deinit:Option<unsafe extern "C" fn()>,get_factory:Option<unsafe extern "C" fn(*const c_char)->*const c_void>}
#[cfg(unix)] unsafe extern "C" { fn fork()->i32; fn setsid()->i32; fn _exit(code:i32)->!; fn kill(pid:i32,signal:i32)->i32; fn getppid()->i32; fn getpid()->i32; fn getsid(pid:i32)->i32; fn execve(path:*const c_char,argv:*const *const c_char,envp:*const *const c_char)->i32; }
#[cfg(unix)] fn fork_a_lingering_child(pid_file:std::ffi::OsString){
 let marker=std::env::var_os("SOURDAW_TEST_PLUGIN_LINGER_MARKER");
 let leaves_group=std::env::var_os("SOURDAW_TEST_PLUGIN_LINGER_SETSID").is_some();
 let child=unsafe{fork()};
 if child==0{
  if leaves_group{unsafe{setsid();}}
  std::thread::sleep(std::time::Duration::from_secs(30));
  if let Some(marker)=marker{let _=std::fs::File::create(marker);}
  unsafe{_exit(0)}
 }
 if leaves_group{
  let deadline=std::time::Instant::now()+std::time::Duration::from_secs(2);
  while unsafe{getsid(child)==getsid(0)}&&std::time::Instant::now()<deadline{std::thread::sleep(std::time::Duration::from_millis(1));}
 }
 let _=std::fs::write(pid_file,child.to_string());
}
#[cfg(unix)] fn end_after_lingering(){
 let Ok(then)=std::env::var("SOURDAW_TEST_PLUGIN_LINGER_THEN") else {return;};
 let end=match then.strip_prefix("now-"){Some(end)=>end,None=>{std::thread::sleep(std::time::Duration::from_millis(200));then.as_str()}};
 match end{
  "abort"=>std::process::abort(),
  "hang"=>loop{std::thread::sleep(std::time::Duration::from_secs(1));},
  "kill-parent"=>{unsafe{kill(getppid(),9);}loop{std::thread::sleep(std::time::Duration::from_secs(1));}},
  code=>std::process::exit(code.parse().unwrap_or(1)),
 }
}
#[cfg(unix)] fn orphan_a_grandchild_then_hang(pid_file:std::ffi::OsString){
 if unsafe{fork()}==0{
  let intermediate=unsafe{getpid()};
  if unsafe{fork()}==0{
   unsafe{setsid();}
   while unsafe{getppid()}==intermediate{std::thread::sleep(std::time::Duration::from_millis(5));}
   let _=std::fs::write(pid_file,unsafe{getpid()}.to_string());
   std::thread::sleep(std::time::Duration::from_secs(30));
   unsafe{_exit(0)}
  }
  unsafe{_exit(0)}
 }
 loop{std::thread::sleep(std::time::Duration::from_secs(1));}
}
#[cfg(unix)] fn fork_bare_children(pid_file:std::ffi::OsString){
 let count:usize=std::env::var("SOURDAW_TEST_PLUGIN_BARE_CHILDREN").ok().and_then(|count|count.parse().ok()).unwrap_or(0);
 let program=std::ffi::CString::new("/bin/sleep").unwrap();
 let seconds=std::ffi::CString::new("30").unwrap();
 let argv=[program.as_ptr(),seconds.as_ptr(),std::ptr::null()];
 let envp=[std::ptr::null::<c_char>()];
 let mut pids=String::new();
 for _ in 0..count{
  let child=unsafe{fork()};
  if child==0{unsafe{setsid();execve(program.as_ptr(),argv.as_ptr(),envp.as_ptr());_exit(127)}}
  if child>0{pids.push_str(&child.to_string());pids.push('\n');}
 }
 let _=std::fs::write(pid_file,pids);
 std::process::abort();
}
#[cfg(unix)] fn fork_a_spinning_child(pid_file:std::ffi::OsString){
 let child=unsafe{fork()};
 if child==0{loop{std::hint::spin_loop();}}
 let _=std::fs::write(pid_file,child.to_string());
}
unsafe extern "C" fn init(_: *const c_char)->bool{
 #[cfg(unix)] if let Some(pid_file)=std::env::var_os("SOURDAW_TEST_PLUGIN_FORK_PID_FILE"){
  fork_a_spinning_child(pid_file);
  if std::env::var_os("SOURDAW_TEST_PLUGIN_FORK_THEN_RETURN").is_some(){return true;}
  loop{std::thread::sleep(std::time::Duration::from_secs(1));}
 }
 #[cfg(unix)] if let Some(pid_file)=std::env::var_os("SOURDAW_TEST_PLUGIN_BARE_CHILDREN_PID_FILE"){fork_bare_children(pid_file);}
 #[cfg(unix)] if let Some(pid_file)=std::env::var_os("SOURDAW_TEST_PLUGIN_ORPHAN_PID_FILE"){orphan_a_grandchild_then_hang(pid_file);}
 #[cfg(unix)] if let Some(pid_file)=std::env::var_os("SOURDAW_TEST_PLUGIN_LINGER_PID_FILE"){fork_a_lingering_child(pid_file);end_after_lingering();return false;}
 if std::env::var_os("SOURDAW_TEST_PLUGIN_HANG").is_some(){loop{std::thread::sleep(std::time::Duration::from_secs(1));}}
 if let Some(code)=std::env::var("SOURDAW_TEST_PLUGIN_EXIT_CODE").ok().and_then(|code|code.parse().ok()){std::process::exit(code);}
 std::process::abort();
}
#[no_mangle] static clap_entry:Entry=Entry{version:Version{major:1,minor:2,revision:0},init:Some(init),deinit:None,get_factory:None};"#,
            )
            .expect("hostile CLAP fixture source should be written");
            let status = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
                .args(["--crate-type", "cdylib", "--edition", "2021"])
                .arg(&source_path)
                .arg("-o")
                .arg(&plugin_path)
                .status()
                .expect("rustc should compile the hostile CLAP fixture");
            assert!(status.success());
            fs::read(&plugin_path).expect("compiled hostile CLAP fixture bytes should be read")
        })
}

pub(in crate::host::plugin_scan_worker) fn build_hostile_clap(
    test_name: &str,
) -> HostileClapFixture {
    let root = std::env::temp_dir().join(format!(
        "sourdaw-hostile-clap-{test_name}-{}",
        std::process::id()
    ));
    fs::create_dir_all(&root).expect("hostile CLAP fixture directory should be created");
    let plugin_path = root.join("hostile.clap");
    fs::write(&plugin_path, compiled_hostile_clap_bytes())
        .expect("hostile CLAP fixture should be written");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&plugin_path, fs::Permissions::from_mode(0o755))
            .expect("hostile CLAP fixture permissions should be set");
    }
    HostileClapFixture { root, plugin_path }
}

pub(in crate::host::plugin_scan_worker) fn hostile_command(plugin_path: &Path) -> Command {
    let mut command = Command::new(std::env::current_exe().expect("test executable should exist"));
    command
        .arg("--exact")
        .arg("host::plugin_scan_worker::tests::plugin_fixtures::hostile_fixture_child")
        .env("SOURDAW_TEST_PLUGIN_PATH", plugin_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command
}
