use std::{
    collections::BTreeMap,
    ffi::{c_void, OsStr, OsString},
    fs::File,
    io,
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
    sync::Arc,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::{Console::*, JobObjects::*, Pipes::CreatePipe, Threading::*},
};

fn boolean(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn hresult(hr: i32) -> io::Result<()> {
    if hr < 0 {
        Err(io::Error::from_raw_os_error(hr & 0xffff))
    } else {
        Ok(())
    }
}

fn size(cols: u16, rows: u16) -> io::Result<COORD> {
    if !(1..=32767).contains(&cols) || !(1..=32767).contains(&rows) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Ungültige Terminalgröße.",
        ));
    }
    Ok(COORD {
        X: cols as i16,
        Y: rows as i16,
    })
}

fn pipe() -> io::Result<(File, File)> {
    let (mut read, mut write) = (null_mut(), null_mut());
    unsafe {
        boolean(CreatePipe(&mut read, &mut write, null(), 0))?;
        Ok((File::from_raw_handle(read), File::from_raw_handle(write)))
    }
}

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut units: Vec<_> = value.encode_wide().collect();
    if units.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    units.push(0);
    Ok(units)
}

// Windows passes one command line; preserve empty arguments, quotes and trailing backslashes.
fn command_line(exe: &Path, args: &[OsString]) -> io::Result<Vec<u16>> {
    let mut line = Vec::new();
    for arg in std::iter::once(exe.as_os_str()).chain(args.iter().map(OsString::as_os_str)) {
        if !line.is_empty() {
            line.push(32);
        }
        // The connectors also inspect Win32_Process.CommandLine for the literal channel switch.
        if !arg.is_empty() && !arg.encode_wide().any(|c| matches!(c, 0 | 9 | 32 | 34)) {
            line.extend(arg.encode_wide());
            continue;
        }
        line.push(34);
        let mut backslashes = 0;
        for c in arg.encode_wide() {
            if c == 0 {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            if c == 92 {
                backslashes += 1;
                continue;
            }
            let count = if c == 34 {
                backslashes * 2 + 1
            } else {
                backslashes
            };
            line.extend(std::iter::repeat_n(92, count));
            backslashes = 0;
            line.push(c);
        }
        line.extend(std::iter::repeat_n(92, backslashes * 2));
        line.push(34);
    }
    line.push(0);
    Ok(line)
}

// A desktop launch owns its Claude session even when its parent is another Claude process.
pub(crate) const PARENT_SESSION_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
];

pub(super) fn environment(
    inherited: impl Iterator<Item = (OsString, OsString)>,
    extra: &[(String, String)],
) -> io::Result<Vec<u16>> {
    let inherited = inherited.filter(|(key, _)| {
        !PARENT_SESSION_VARS
            .iter()
            .any(|name| key.eq_ignore_ascii_case(name))
    });
    let mut env = BTreeMap::new();
    for (key, val) in inherited.chain(extra.iter().map(|(k, v)| (k.into(), v.into()))) {
        env.insert(key.to_string_lossy().to_uppercase(), (key, val));
    }
    let mut block = Vec::new();
    for (_, (mut key, val)) in env {
        key.push("=");
        key.push(val);
        block.extend(wide(&key)?);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
            let mut buf = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            boolean(InitializeProcThreadAttributeList(
                buf.as_mut_ptr().cast(),
                2,
                0,
                &mut bytes,
            ))?;
            Ok(Self(buf))
        }
    }
    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }
    fn set(&mut self, key: u32, data: *const c_void) -> io::Result<()> {
        unsafe {
            boolean(UpdateProcThreadAttribute(
                self.ptr(),
                0,
                key as usize,
                data,
                size_of::<HANDLE>(),
                null_mut(),
                null(),
            ))
        }
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) }
    }
}

pub struct Console(HPCON, std::cell::Cell<(u16, u16)>);
impl Console {
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        if self.1.get() != (cols, rows) {
            unsafe {
                hresult(ResizePseudoConsole(self.0, size(cols, rows)?))?;
            }
            self.1.set((cols, rows));
        }
        Ok(())
    }
}
impl Drop for Console {
    fn drop(&mut self) {
        unsafe { ClosePseudoConsole(self.0) }
    }
}

pub struct Process(pub OwnedHandle);
impl Process {
    pub fn wait(&self, ms: u32) -> io::Result<bool> {
        match unsafe { WaitForSingleObject(self.0.as_raw_handle(), ms) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }
}

pub struct Terminal {
    pub job: OwnedHandle,
    pub console: Console,
    pub process: Arc<Process>,
    pub input: File,
    pub output: File,
    pub pid: u32,
}

pub fn process_gone(pid: u32) -> bool {
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return io::Error::last_os_error().raw_os_error() == Some(87);
        }
        let handle = OwnedHandle::from_raw_handle(handle);
        WaitForSingleObject(handle.as_raw_handle(), 0) == WAIT_OBJECT_0
    }
}

pub fn job_contains(job: &OwnedHandle, pid: u32) -> bool {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return false;
        }
        let process = OwnedHandle::from_raw_handle(process);
        let mut member = 0;
        IsProcessInJob(process.as_raw_handle(), job.as_raw_handle(), &mut member) != 0
            && member != 0
    }
}

pub fn spawn(
    exe: &Path,
    args: &[OsString],
    cwd: &Path,
    env: &[(String, String)],
    cols: u16,
    rows: u16,
) -> io::Result<Terminal> {
    let exe_w = wide(exe.as_os_str())?;
    let cwd_w = wide(cwd.as_os_str())?;
    let mut line = command_line(exe, args)?;
    let env = environment(std::env::vars_os(), env)?;
    let (input_read, input) = pipe()?;
    let (output, output_write) = pipe()?;
    unsafe {
        let mut handle = 0;
        hresult(CreatePseudoConsole(
            size(cols, rows)?,
            input_read.as_raw_handle(),
            output_write.as_raw_handle(),
            0,
            &mut handle,
        ))?;
        let console = Console(handle, (cols, rows).into());
        let raw_job = CreateJobObjectW(null(), null());
        if raw_job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw_job);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        boolean(SetInformationJobObject(
            raw_job,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of_val(&limits) as u32,
        ))?;
        let mut attrs = Attributes::new()?;
        attrs.set(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, handle as *const c_void)?;
        attrs.set(
            PROC_THREAD_ATTRIBUTE_JOB_LIST,
            (&raw_job as *const HANDLE).cast(),
        )?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        // Null standard handles keep Windows from duplicating the parent's redirected pipes.
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.lpAttributeList = attrs.ptr();
        let mut info = PROCESS_INFORMATION::default();
        boolean(CreateProcessW(
            exe_w.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT,
            env.as_ptr().cast(),
            cwd_w.as_ptr(),
            &startup.StartupInfo,
            &mut info,
        ))?;
        drop(OwnedHandle::from_raw_handle(info.hThread));
        Ok(Terminal {
            job,
            console,
            process: Arc::new(Process(OwnedHandle::from_raw_handle(info.hProcess))),
            input,
            output,
            pid: info.dwProcessId,
        })
    }
}
