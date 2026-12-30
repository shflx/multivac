using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

namespace Multivac.Host {
    internal sealed partial class Supervisor {
        readonly object gate = new object();
        readonly Stream output = Console.OpenStandardOutput();
        volatile bool stopping, ioFailed, overflow;
        long bytes;

        static Thread Start(ThreadStart action) {
            var thread = new Thread(action) { IsBackground = true };
            thread.Start();
            return thread;
        }
        void Send(object message) {
            lock (gate) {
                byte[] data = Utf8.GetBytes(json.Serialize(message) + "\n");
                try { output.Write(data, 0, data.Length); output.Flush(); }
                catch (IOException) { stopping = true; }
            }
        }
        Thread Forward(Stream source, Stream target) {
            return Start(delegate {
                try { source.CopyTo(target); target.Flush(); }
                catch (IOException) { ioFailed = true; stopping = true; }
            });
        }
        void WatchStop() {
            Start(delegate {
                try { input.ReadByte(); }
                catch (IOException) {}
                finally { stopping = true; }
            });
        }
        static string StdioEvent(string token) {
            return @"Local\Multivac.Stdio." + Guid.Parse(token).ToString("N");
        }
        static int StopStdio(string token, int supervisorPid) {
            string name = StdioEvent(token);
            // 取消可能早于监护器读完请求头。PID 仅用于观察退出，不用于发送停止信号。
            using (var supervisor = Process.GetProcessById(supervisorPid)) {
                while (!supervisor.HasExited) {
                    EventWaitHandle signal;
                    if (EventWaitHandle.TryOpenExisting(name, out signal)) {
                        using (signal) signal.Set();
                        break;
                    }
                    Thread.Sleep(20);
                }
            }
            return 0;
        }
        // 只有确认 Job 为空后才能返回 0。启动结果不明时不能用 127 代替停止证明。
        int Stdio(Request req) {
            bool created;
            using (var signal = new EventWaitHandle(false, EventResetMode.ManualReset, StdioEvent(req.token), out created))
            using (var parent = Process.GetProcessById(req.parentPid))
            using (var job = new Job()) {
                if (!created || parent.HasExited) return 127;
                if (signal.WaitOne(0)) return 0;
                try { job.Launch(req.program, req.args, req.directory, req.env, false, null); }
                catch { if (job.LaunchUncertain) throw; return 127; }
                var stdout = Forward(job.Output, output);
                var stderr = Forward(job.Error, Console.OpenStandardError());
                Start(delegate {
                    try { using (var sink = job.Input) input.CopyTo(sink); }
                    catch (IOException) {}
                    catch (ObjectDisposedException) { /* 子进程先结束时，Job 也会关闭管道。 */ }
                    finally { stopping = true; }
                });
                // 子进程不读 stdin 时，转发线程会卡在写入，不能依赖它读到 EOF 才开始宽限期。
                while (!stopping && !job.Exited && !parent.HasExited && !signal.WaitOne(50)) {}
                var grace = Stopwatch.StartNew();
                while (!job.Empty && grace.ElapsedMilliseconds < req.graceMillis) Thread.Sleep(20);
                if (!job.Empty) job.Stop();
                while (!job.Empty || !job.Exited) Thread.Sleep(20);
                stdout.Join(); stderr.Join();
                return ioFailed ? 125 : 0;
            }
        }
        Thread Log(Stream source, FileStream log) {
            return Start(delegate {
                var buffer = new byte[16384];
                int n;
                try {
                    while ((n = source.Read(buffer, 0, buffer.Length)) != 0) {
                        lock (gate) {
                            bytes += n;
                            log.Write(buffer, 0, n);
                            log.Flush();
                            if (log.Length > 2097152) {
                                log.Seek(-1048576, SeekOrigin.End);
                                using (var tail = new MemoryStream()) {
                                    log.CopyTo(tail);
                                    log.SetLength(0);
                                    log.Position = 0;
                                    var data = tail.ToArray();
                                    int skip = Array.IndexOf(data, (byte)10) + 1;
                                    log.Write(data, skip, data.Length - skip);
                                }
                            }
                            Send(new { output = Convert.ToBase64String(buffer, 0, n) });
                        }
                    }
                } catch (IOException) { ioFailed = true; stopping = true; }
            });
        }
        int Bash(Request req) {
            bool spawnError = false, timedOut = false;
            int? code = null;
            using (var job = new Job())
            using (var log = new FileStream(req.log, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read)) {
                try {
                    job.Launch(req.program, new [] { "--noprofile", "--norc", "-c", req.command },
                        req.directory, req.env, false, null);
                } catch {
                    if (job.LaunchUncertain) throw;
                    spawnError = true;
                }
                if (!spawnError) {
                    job.Input.Dispose();
                    WatchStop();
                    Send(new { pid = job.Pid });
                    Thread stdout = Log(job.Output, log), stderr = Log(job.Error, log);
                    var elapsed = Stopwatch.StartNew();
                    long nextPoll = 0;
                    int? port = null;
                    bool terminated = false;
                    // 根命令结束后仍需看管后台服务，直到整个 Job 没有活动成员。
                    while (true) {
                        if (code == null && job.Exited) {
                            code = job.ExitCode;
                            Send(new { rootExited = true, code });
                        }
                        if (code != null && job.Empty) break;
                        if (!timedOut && elapsed.ElapsedMilliseconds >= req.timeoutMillis) {
                            timedOut = stopping = true;
                            Send(new { timedOut = true });
                        }
                        if (Interlocked.Read(ref bytes) > req.maxBytes) overflow = stopping = true;
                        if (stopping && !terminated) { job.Stop(); terminated = true; }
                        if (!stopping && elapsed.ElapsedMilliseconds >= nextPoll) {
                            var value = Listeners.Port(job);
                            if (port != value) { port = value; Send(new { port }); }
                            nextPoll = elapsed.ElapsedMilliseconds + 500;
                        }
                        Thread.Sleep(20);
                    }
                    stdout.Join(); stderr.Join();
                    if (ioFailed) throw new IOException();
                    if (bytes > req.maxBytes) overflow = stopping = true;
                }
                var receipt = new { version = 1, backend = "win32", req.token, pid = job.Pid == 0 ? (int?)null : job.Pid,
                    identity = job.Created.ToString(), code, stopping, spawnError, timedOut, req.timeoutMillis,
                    groupStopped = true, treeStopped = true, bytes, overflow, endedAt = DateTime.UtcNow.ToString("o") };
                string pending = req.receipt + ".pending";
                using (var file = new FileStream(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    byte[] data = Utf8.GetBytes(json.Serialize(receipt));
                    file.Write(data, 0, data.Length);
                    file.Flush(true);
                }
                Job.Check(Files.Publish(pending, req.receipt, false) == 0);
                Send(new { done = true });
                return 0;
            }
        }
    }
}
