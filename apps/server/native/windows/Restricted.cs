using System;
using System.IO;
using System.Threading;

namespace Multivac.Host {
    internal sealed partial class Supervisor {
        // 普通非零返回保留原退出码。无标记的进程退出表示助手自身状态未知。
        const int Confirmed = 0x5a540000;
        int Restricted(Request req) {
            if (req.inputLength < 0 || req.inputLength > 4 * 1024 * 1024) throw new InvalidDataException();
            byte[] payload = new byte[req.inputLength];
            for (int offset = 0; offset < payload.Length;) {
                int n = input.Read(payload, offset, payload.Length - offset);
                if (n == 0) throw new EndOfStreamException();
                offset += n;
            }
            WatchStop();
            using (var job = new Job()) {
                bool launched = false, stopped = false;
                try {
                    using (var app = new Container())
                    using (var copy = new WorkingCopy(req, app, () => stopping)) {
                        copy.Prepare();
                        if (stopping) return Confirmed | 130;
                        job.Launch(copy.Program, req.args, copy.DirectoryName, req.env, false, app.Restrict);
                        launched = true;
                        var stdout = Forward(job.Output, output);
                        var stderr = Forward(job.Error, Console.OpenStandardError());
                        var stdin = Start(delegate {
                            try {
                                using (var sink = job.Input) sink.Write(payload, 0, payload.Length);
                            } catch (IOException) { /* 命令可不读取全部输入。 */ }
                        });
                        while (!job.Exited && !stopping) Thread.Sleep(10);
                        if (!job.Empty) job.Stop();
                        while (!job.Empty || !job.Exited) Thread.Sleep(10);
                        stopped = true;
                        stdin.Join(); stdout.Join(); stderr.Join();
                        if (stopping || ioFailed) return Confirmed | 130;
                        if (job.ExitCode == 0) copy.Publish();
                        return Confirmed | (job.ExitCode >= 0 && job.ExitCode < 65536 ? job.ExitCode : 125);
                    }
                } catch (Exception error) {
                    if (job.LaunchUncertain || (launched && !stopped)) throw;
                    if (error is OperationCanceledException && stopping) return Confirmed | 130;
                    Console.Error.WriteLine("Restricted operation denied or incomplete.");
                    return Confirmed | 125;
                }
            }
        }
    }
}
