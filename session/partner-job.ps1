param([int]$Worker, [Parameter(Mandatory)][guid]$Run, [switch]$Probe)
$ErrorActionPreference = 'Stop'
# The Node worker waits for an IPC grant. It cannot spawn npm or Git before assignment.
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class PartnerJob {
  [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr OpenJobObject(uint access,bool inherit,string name);
  [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa,string name);
  [DllImport("kernel32",SetLastError=true)] static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int kind,IntPtr info,int size);
  [DllImport("kernel32",SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr info,int size,IntPtr returned);
  [DllImport("kernel32",SetLastError=true)] static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok) { if (!ok) throw new System.ComponentModel.Win32Exception(); }
  public static bool Empty(string name) {
    IntPtr job=OpenJobObject(4,false,name); // JOB_OBJECT_QUERY
    if (job==IntPtr.Zero) {
      if (Marshal.GetLastWin32Error()==2) return true; // ERROR_FILE_NOT_FOUND
      throw new System.ComponentModel.Win32Exception();
    }
    IntPtr data=Marshal.AllocHGlobal(48);
    try {
      Check(QueryInformationJobObject(job,1,data,48,IntPtr.Zero));
      return Marshal.ReadInt32(data,40)==0;
    } finally { Marshal.FreeHGlobal(data); CloseHandle(job); }
  }
  public static void Watch(int pid,string name) {
    IntPtr job=CreateJobObject(IntPtr.Zero,name);
    Check(job!=IntPtr.Zero);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on x64 and 112 on x86.
    int size=IntPtr.Size==8?144:112;
    IntPtr data=Marshal.AllocHGlobal(size);
    try {
      Marshal.Copy(new byte[size],0,data,size);
      Marshal.WriteInt32(data,16,0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      Check(SetInformationJobObject(job,9,data,size));
      IntPtr child=OpenProcess(0x101,false,pid); // PROCESS_TERMINATE | PROCESS_SET_QUOTA
      Check(child!=IntPtr.Zero);
      try { Check(AssignProcessToJobObject(job,child)); } finally { CloseHandle(child); }
      var cancel=new ManualResetEventSlim(false);
      var input=new Thread(delegate() { try {Console.ReadLine();} finally {cancel.Set();} });
      input.IsBackground=true; input.Start();
      Console.WriteLine("ready"); Console.Out.Flush();
      bool killed=false;
      while (true) {
        Check(QueryInformationJobObject(job,1,data,48,IntPtr.Zero));
        if (Marshal.ReadInt32(data,40)==0) break; // ActiveProcesses in BASIC_ACCOUNTING_INFORMATION
        if (!killed && cancel.IsSet) {Check(TerminateJobObject(job,1)); killed=true;}
        Thread.Sleep(25);
      }
      Console.WriteLine("empty"); Console.Out.Flush();
    } finally { CloseHandle(job); Marshal.FreeHGlobal(data); }
  }
}
'@
$jobName = 'Global\Hallosaurus-Partner-' + $Run.ToString('D')
if ($Probe) { if ([PartnerJob]::Empty($jobName)) { 'empty' } else { 'active' } }
else { [PartnerJob]::Watch($Worker,$jobName) }

