using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Multivac.Host {
    internal static class Terminal {
        [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);
        // 只在作业已清空时标明退出事实。ConPTY 关闭或助手意外崩溃不具有这个标志。
        const int Confirmed = 0x5a530000;
        public static int Run(string mode, string[] args) {
            string name = @"Local\Multivac.Terminal." + Guid.Parse(args[1]).ToString("N");
            if (mode == "terminal-stop") {
                using (var signal = EventWaitHandle.OpenExisting(name)) signal.Set();
                return 0;
            }
            bool created;
            using (var signal = new EventWaitHandle(false, EventResetMode.ManualReset, name, out created))
            using (var parent = Process.GetProcessById(Int32.Parse(args[2])))
            using (var job = new Job()) {
                if (!created || parent.HasExited) return Confirmed | 125;
                Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
                var env = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
                foreach (DictionaryEntry item in Environment.GetEnvironmentVariables()) {
                    string key = (string)item.Key;
                    if (!key.StartsWith("=")) env[key] = (string)item.Value;
                }
                string shell = args[3];
                env["SHELL"] = shell.Replace('\\','/');
                env["CHERE_INVOKING"] = "1"; // Git Bash 登录脚本保留项目 cwd。
                var command = new List<string> { "--login", "-i" };
                if (args.Length > 4) {
                    command.Add("-c");
                    command.Add(Encoding.UTF8.GetString(Convert.FromBase64String(args[4])));
                }
                try { job.Launch(shell, command.ToArray(), Environment.CurrentDirectory, env, true, null); }
                catch { if (job.Pid == 0 && !job.LaunchUncertain) return Confirmed | 127; throw; }
                while (!job.Exited && !parent.HasExited && !signal.WaitOne(80)) {}
                if (!job.Empty) {
                    GenerateConsoleCtrlEvent(0, 0);
                    for (int i = 0; i < 10 && !job.Empty; i++) Thread.Sleep(50);
                    if (!job.Empty) job.Stop();
                }
                while (!job.Empty || !job.Exited) Thread.Sleep(20);
                return Confirmed | (job.ExitCode & 0xffff);
            }
        }
    }
}
