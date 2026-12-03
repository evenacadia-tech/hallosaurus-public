param([int]$Eigentuemer, [int]$BudgetMs, [int]$GesamtMs)
$ErrorActionPreference = 'Stop'
$seitStart = [Diagnostics.Stopwatch]::StartNew()
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class Sprachwache {
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct Extended {
        public Basic Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref Extended information, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int informationClass, out Accounting information, uint length, IntPtr returnedLength);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);

    public static void Run(int ownerPid, int budgetMs, int totalMs, Stopwatch clock) {
        // This helper was spawned before its owner joined the job. All later owner descendants
        // inherit the job, even when their PID was never reported to the budget account.
        IntPtr owner = OpenProcess(0x00100101, false, ownerPid); // SYNCHRONIZE | SET_QUOTA | TERMINATE
        if (owner == IntPtr.Zero) throw new Win32Exception();
        IntPtr job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
        try {
            if (job == IntPtr.Zero) throw new Win32Exception();
            var limits = new Extended();
            limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(Extended)))) throw new Win32Exception();
            if (!AssignProcessToJobObject(job, owner)) throw new Win32Exception();
            var input = new ConcurrentQueue<string>();
            new Thread(() => {
                try {
                    for (string line; (line = Console.ReadLine()) != null;) input.Enqueue(line);
                } finally { input.Enqueue(""); }
            }) { IsBackground = true }.Start();
            var active = new HashSet<string>();
            long charged = 0, last = clock.ElapsedMilliseconds;
            bool done = false;
            Console.WriteLine("ready");
            while (WaitForSingleObject(owner, 10) == 0x102) {
                long now = clock.ElapsedMilliseconds;
                charged += (now - last) * active.Count;
                last = now;
                if (now >= totalMs || charged >= budgetMs) return;
                string line;
                if (!input.TryDequeue(out line)) continue;
                if (line.Length == 0 && done) continue; // Let a normal owner exit keep its own exit code.
                string[] words = line.Split(' ');
                if (words.Length < 2) return;
                bool treeEmpty = false;
                switch (words[1]) {
                    case "start":
                        if (done || words.Length != 3 || !active.Add(words[2])) return;
                        break;
                    case "end":
                        if (words.Length != 3 || !active.Remove(words[2])) return;
                        break;
                    case "end-if-alone":
                        // The owner has stopped spawning. Only zero job children proves that even
                        // an unreported native grandchild is gone. A PID scan cannot prove this.
                        Accounting accounting;
                        if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                            throw new Win32Exception();
                        treeEmpty = accounting.ActiveProcesses == 1;
                        if (treeEmpty) active.Clear();
                        break;
                    case "status":
                        break;
                    case "done":
                        if (active.Count != 0) return;
                        done = true;
                        break;
                    default:
                        return;
                }
                Console.WriteLine("ok " + words[0] + " " + charged + " " + active.Count + " " + now + " " + (treeEmpty ? 1 : 0));
            }
        } finally {
            // Closing the only job handle ends the owner and every remaining descendant.
            if (job != IntPtr.Zero) CloseHandle(job);
            CloseHandle(owner);
        }
    }
}
'@
[Sprachwache]::Run($Eigentuemer, $BudgetMs, $GesamtMs, $seitStart)
