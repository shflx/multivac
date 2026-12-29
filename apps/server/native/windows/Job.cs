using System;
using System.IO;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Multivac.Host {
    // 每次启动独占一个无名 Job。助手崩溃或宿主断开后没有其他进程能替它持有 Job 句柄。
    internal sealed class Job : IDisposable {
        const uint Suspended = 4, Extended = 0x80000, UnicodeEnvironment = 0x400, NoWindow = 0x08000000;
        const uint KillOnClose = 0x2000, ActiveLimit = 8;
        [StructLayout(LayoutKind.Sequential)]
        struct Limits {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcess, PeakJob;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Accounting {
            public long UserTime, KernelTime, PeriodUser, PeriodKernel;
            public uint Faults, Total, Active, Terminated;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Startup {
            public int Size;
            public IntPtr Reserved, Desktop, Title;
            public uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
            public ushort Show, ReservedLength;
            public IntPtr ReservedData, Input, Output, Error, Attributes;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo { public IntPtr Process, Thread; public int Pid, Tid; }
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetInformationJobObject(IntPtr h, int type, ref Limits data, int length);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool QueryInformationJobObject(IntPtr h, int type, out Accounting data, int length, IntPtr written);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool AssignProcessToJobObject(IntPtr h, IntPtr p);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool IsProcessInJob(IntPtr p, IntPtr h, out bool result);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool TerminateJobObject(IntPtr h, uint exitCode);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool CreateProcessW(string file, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes,
            bool inherit, uint flags, IntPtr environment, string cwd, ref Startup startup, out ProcessInfo info);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetProcessTimes(IntPtr h, out long created, out long exited, out long kernel, out long user);
        [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr h, int timeout);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
        [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

        IntPtr job, process;
        public int Pid { get; private set; }
        public long Created { get; private set; }
        public bool LaunchUncertain { get; private set; }
        public FileStream Input, Output, Error;
        public static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
        public bool Empty {
            get {
                Accounting data;
                Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
                return data.Active == 0;
            }
        }
        public bool Exited {
            get {
                uint result = WaitForSingleObject(process, 0);
                Check(result == 0 || result == 258);
                return result == 0;
            }
        }
        public int ExitCode { get { int code; Check(GetExitCodeProcess(process, out code)); return code; } }
        public void Stop() { Check(TerminateJobObject(job, 1)); }
        public bool Contains(int pid) {
            IntPtr p = OpenProcess(0x1000, false, pid);
            if (p == IntPtr.Zero) return false;
            try { bool member; return IsProcessInJob(p, job, out member) && member; }
            finally { CloseHandle(p); }
        }

        // 按 Windows CRT 的规则处理空参数、引号前的反斜线及结尾反斜线。
        internal static string Quote(string value) {
            if (value == null || value.IndexOf('\0') >= 0) throw new ArgumentException("argument");
            var result = new StringBuilder("\"");
            int count = 0;
            foreach (char c in value) {
                if (c == '\\') { count++; continue; }
                result.Append('\\', c == '"' ? count * 2 + 1 : count).Append(c);
                count = 0;
            }
            return result.Append('\\', count * 2).Append('"').ToString();
        }
        static string EnvironmentBlock(Dictionary<string,string> env) {
            var entries = new SortedDictionary<string,string>(StringComparer.OrdinalIgnoreCase);
            foreach (var pair in env) {
                if (pair.Key.Length == 0 || pair.Key.IndexOfAny(new [] {'\0','='}) >= 0 || pair.Value.IndexOf('\0') >= 0)
                    throw new ArgumentException("environment");
                entries[pair.Key] = pair.Value;
            }
            var data = new StringBuilder();
            foreach (var entry in entries) data.Append(entry.Key).Append('=').Append(entry.Value).Append('\0');
            return data.Append('\0').ToString();
        }
        // 保留管道父端的所有权。部分运行时关闭 FileStream 后仍保留原句柄，
        // 导致子进程读不到 EOF。SafeFileHandle 可重复释放，不直接二次关闭原始句柄。
        sealed class PipeStream : FileStream {
            readonly SafeFileHandle pipe;
            public PipeStream(SafeFileHandle pipe, FileAccess access) : base(pipe, access, 4096, false) {
                this.pipe = pipe;
            }
            protected override void Dispose(bool disposing) {
                try { base.Dispose(disposing); }
                finally { if (disposing && pipe != null) pipe.Dispose(); }
            }
        }
        static FileStream Pipe(bool parentWrites, List<SafeFileHandle> handles) {
            SafeFileHandle read, write;
            Check(CreatePipe(out read, out write, IntPtr.Zero, 0));
            var child = parentWrites ? read : write;
            var parent = parentWrites ? write : read;
            handles.Add(child);
            try {
                Check(SetHandleInformation(child, 1, 1));
                return new PipeStream(parent, parentWrites ? FileAccess.Write : FileAccess.Read);
            } catch {
                parent.Dispose();
                throw;
            }
        }

        public void Launch(string file, string[] args, string cwd, Dictionary<string,string> env, bool console,
            Action<ProcessAttributes> restrict) {
            if (String.IsNullOrEmpty(file) || file.Length < 3 || file[1] != ':' || file[2] != '\\' ||
                !file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) throw new ArgumentException("exe");
            var command = new StringBuilder(Quote(file));
            foreach (var arg in args) command.Append(' ').Append(Quote(arg));
            if (command.Length >= 32767) throw new ArgumentException("command too long");

            job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
            Check(job != IntPtr.Zero);
            var limits = new Limits { Flags = KillOnClose };
            if (restrict != null) { limits.Flags |= ActiveLimit; limits.ActiveProcessLimit = 1; }
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));

            var handles = new List<SafeFileHandle>();
            IntPtr environment = Marshal.StringToHGlobalUni(EnvironmentBlock(env));
            try {
                var startup = new Startup { Size = Marshal.SizeOf(typeof(Startup)) };
                using (var attributes = new ProcessAttributes((console ? 0 : 1) + (restrict == null ? 0 : 3))) {
                    if (!console) {
                        Input = Pipe(true, handles);
                        Output = Pipe(false, handles);
                        Error = Pipe(false, handles);
                        startup.Flags = 0x101; // 仅允许子进程继承三条管道，后台窗口隐藏。
                        startup.Show = 0;
                        startup.Input = handles[0].DangerousGetHandle();
                        startup.Output = handles[1].DangerousGetHandle();
                        startup.Error = handles[2].DangerousGetHandle();
                        attributes.Handles(new [] { startup.Input, startup.Output, startup.Error });
                    }
                    if (restrict != null) restrict(attributes);
                    startup.Attributes = attributes.Pointer;
                    ProcessInfo info;
                    Check(CreateProcessW(file, command, IntPtr.Zero, IntPtr.Zero, !console,
                        Suspended | Extended | UnicodeEnvironment | (console ? 0u : NoWindow),
                        environment, cwd, ref startup, out info));
                    process = info.Process;
                    LaunchUncertain = true;
                    try {
                        // 不兼容的父作业或启动条件都必须在第一条用户指令运行前失败。
                        Check(AssignProcessToJobObject(job, process));
                        long created, exited, kernel, user;
                        Check(GetProcessTimes(process, out created, out exited, out kernel, out user));
                        Check(ResumeThread(info.Thread) == 1);
                        Created = created;
                        Pid = info.Pid;
                        LaunchUncertain = false;
                    } catch {
                        if (!Exited) Check(TerminateProcess(process, 1));
                        Check(WaitForSingleObject(process, 5000) == 0);
                        LaunchUncertain = false;
                        throw;
                    } finally { CloseHandle(info.Thread); }
                }
            } finally {
                Marshal.FreeHGlobal(environment);
                foreach (var h in handles) h.Dispose();
            }
        }
        public void Dispose() {
            if (job != IntPtr.Zero) { CloseHandle(job); job = IntPtr.Zero; }
            if (process != IntPtr.Zero) { CloseHandle(process); process = IntPtr.Zero; }
            if (Input != null) Input.Dispose();
            if (Output != null) Output.Dispose();
            if (Error != null) Error.Dispose();
        }
    }

    internal sealed class ProcessAttributes : IDisposable {
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value,
            IntPtr size, IntPtr previous, IntPtr written);
        [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
        readonly List<IntPtr> memory = new List<IntPtr>();
        public IntPtr Pointer { get; private set; }
        public ProcessAttributes(int count) {
            if (count == 0) return;
            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, count, 0, ref bytes);
            Pointer = Marshal.AllocHGlobal(bytes);
            Job.Check(InitializeProcThreadAttributeList(Pointer, count, 0, ref bytes));
        }
        public IntPtr Allocate(int bytes) {
            var value = Marshal.AllocHGlobal(bytes);
            memory.Add(value);
            return value;
        }
        public void Add(int key, IntPtr value, int bytes) {
            Job.Check(UpdateProcThreadAttribute(Pointer, 0, new IntPtr(key), value, new IntPtr(bytes), IntPtr.Zero, IntPtr.Zero));
        }
        public void UInt(int key, int value) {
            var buffer = Allocate(4);
            Marshal.WriteInt32(buffer, value);
            Add(key, buffer, 4);
        }
        public void Handles(IntPtr[] handles) {
            int size = handles.Length * IntPtr.Size;
            IntPtr buffer = Allocate(size);
            Marshal.Copy(handles, 0, buffer, handles.Length);
            Add(0x20002, buffer, size);
        }
        public void Dispose() {
            if (Pointer != IntPtr.Zero) {
                DeleteProcThreadAttributeList(Pointer);
                Marshal.FreeHGlobal(Pointer);
                Pointer = IntPtr.Zero;
            }
            foreach (var entry in memory) Marshal.FreeHGlobal(entry);
            memory.Clear();
        }
    }
}
