using System;
using System.IO;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace Multivac.Host {
    // 受限执行只看到单次副本。Child 退出并核实 Job 为空后，从头核对输出，再用宿主身份发布。
    internal sealed class WorkingCopy : IDisposable {
        readonly Request req;
        readonly Container container;
        readonly string root, bin, work, git;
        readonly Dictionary<string,string> before = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        readonly bool repository, script;
        readonly Func<bool> cancelled;
        readonly byte[] buffer = new byte[64 * 1024];
        int entries;
        long bytes;
        public string Program { get; private set; }
        public string DirectoryName { get; private set; }

        public WorkingCopy(Request request, Container app, Func<bool> cancelled) {
            this.cancelled = cancelled;
            req = request;
            container = app;
            root = Path.Combine(Path.GetTempPath(), "mv-" + Guid.NewGuid().ToString("N"));
            bin = Path.Combine(root, "bin");
            work = Path.Combine(root, "work");
            git = Path.Combine(root, "git");
            repository = req.commonDirectory != null;
            script = String.Equals(Path.GetFileName(req.program), "node.exe", StringComparison.OrdinalIgnoreCase);
        }
        static bool Same(string a, string b) { return String.Equals(a, b, StringComparison.OrdinalIgnoreCase); }
        static string Suffix(string path, string parent) {
            if (Same(path, parent)) return "";
            if (!path.StartsWith(parent + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            return path.Substring(parent.Length + 1);
        }
        void CheckStop() {
            if (cancelled()) throw new OperationCanceledException();
        }
        // 同一副本串行处理，复用缓冲区；大文件也在每块之间响应宿主断开。
        int ReadBlock(Stream input) {
            CheckStop();
            return input.Read(buffer, 0, buffer.Length);
        }
        void CopyBlocks(Stream input, Stream output) {
            int count;
            while ((count = ReadBlock(input)) != 0) output.Write(buffer, 0, count);
        }
        string Digest(string path) {
            using (var file = File.OpenRead(path))
            using (var hash = SHA256.Create()) {
                Files.CheckHandle(file.SafeFileHandle, path, true);
                int count;
                while ((count = ReadBlock(file)) != 0) hash.TransformBlock(buffer, 0, count, buffer, 0);
                hash.TransformFinalBlock(buffer, 0, 0);
                return Convert.ToBase64String(hash.Hash);
            }
        }
        void Account(string path) {
            Files.CheckAttributes((uint)File.GetAttributes(path));
            if (++entries > 50000) throw new InvalidDataException("entries");
            if (!Directory.Exists(path)) {
                bytes += new FileInfo(path).Length;
                if (bytes > 512L * 1024 * 1024) throw new InvalidDataException("size");
            }
        }
        void CopyFile(string path, string target, bool track, bool singleLink = true) {
            CheckStop();
            using (var source = File.OpenRead(path))
            using (var dest = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                Files.CheckHandle(source.SafeFileHandle, path, singleLink);
                CopyBlocks(source, dest);
            }
            if (track) before.Add(target, Digest(target));
        }
        void CopyTree(string source, string target, bool track, bool excludeGit) {
            CheckStop();
            Files.CheckPath(source, false, true);
            foreach (string path in Directory.EnumerateFileSystemEntries(source)) {
                CheckStop();
                string name = Path.GetFileName(path);
                if (excludeGit && Same(name, ".git")) continue;
                Account(path);
                string dest = Path.Combine(target, name);
                if (Directory.Exists(path)) {
                    Directory.CreateDirectory(dest);
                    CopyTree(path, dest, track, excludeGit);
                } else CopyFile(path, dest, track);
            }
        }
        public void Prepare() {
            CheckStop();
            if (!script && !Same(Path.GetFileName(req.program), "git.exe")) throw new UnauthorizedAccessException();
            Files.PrivateDirectory(root);
            container.Grant(root, false, false);
            Directory.CreateDirectory(bin);
            Directory.CreateDirectory(work);
            container.Grant(work, script, true);
            DirectoryName = work;
            Program = Path.Combine(bin, Path.GetFileName(req.program));
            Files.CheckPath(req.program, false, false);
            // Node 和 Git 的可执行文件可能由安装器硬链接。只复制，不在原位置授权。
            CopyFile(req.program, Program, false, false);
            if (!script) {
                foreach (string dll in Directory.EnumerateFiles(Path.GetDirectoryName(req.program), "*.dll")) {
                    CheckStop();
                    Files.CheckPath(dll, false, false);
                    CopyFile(dll, Path.Combine(bin, Path.GetFileName(dll)), false, false);
                }
            }
            container.Grant(bin, false, true);
            req.env["PATH"] = bin + ";" + Environment.SystemDirectory;
            req.env["HOME"] = req.env["TMPDIR"] = req.env["TEMP"] = req.env["TMP"] = work;
            if (script) {
                if (req.write.Length != 1 || !Same(req.write[0], req.directory)) throw new UnauthorizedAccessException();
                CopyTree(req.directory, work, true, true);
                // 旧文件工具使用传入的绝对路径，脚本正文和普通参数不作字符串替换。
                if (req.args.Length == 4 && req.args[0] == "-e" && Path.IsPathRooted(req.args[3]))
                    req.args[3] = Path.Combine(work, Suffix(Path.GetFullPath(req.args[3]), req.directory));
                return;
            }
            req.env["GIT_CONFIG_GLOBAL"] = Path.Combine(root, "no-global");
            if (!repository) {
                if (req.read.Length != 1 || req.write.Length != 0 || req.args.Length < 3 ||
                    req.args[1] != "--file" || !Same(req.args[2], req.read[0])) throw new UnauthorizedAccessException();
                Account(req.read[0]);
                req.args[2] = Path.Combine(work, "global-config");
                CopyFile(req.read[0], req.args[2], false);
                return;
            }
            Directory.CreateDirectory(git);
            container.Grant(git, req.branch != null, true);
            CopyTree(req.commonDirectory, git, req.branch != null, false);
            string metadata = Path.Combine(git, Suffix(req.gitDirectory, req.commonDirectory));
            req.env["GIT_COMMON_DIR"] = git;
            bool hasWork = false;
            for (int i = 0; i < req.args.Length; i++) {
                if (req.args[i] == "--git-dir=" + req.gitDirectory) req.args[i] = "--git-dir=" + metadata;
                else if (req.args[i] == "--work-tree=" + req.directory) {
                    req.args[i] = "--work-tree=" + work;
                    hasWork = true;
                }
            }
            if (hasWork) CopyTree(req.directory, work, false, true);
            else DirectoryName = metadata;
        }
        sealed class Change {
            public string From, To, Temp, Original;
            public int Order;
        }
        int Order(string relative) {
            if (script) return 0;
            string prefix = Suffix(req.gitDirectory, req.commonDirectory).Replace('\\', '/');
            if (prefix != "") prefix += "/";
            if (Regex.IsMatch(relative, @"^objects/[0-9a-f]{2}/(?:[0-9a-f]{38}|[0-9a-f]{62})$")) return 0;
            if (relative == prefix + "index" || relative == prefix + "COMMIT_EDITMSG") return 1;
            if (relative == prefix + "logs/HEAD" || relative == "logs/" + req.branch) return 2;
            if (relative == req.branch) return 3;
            throw new InvalidDataException("outside allowed git output");
        }
        void Collect(string source, string destination, List<Change> changes) {
            foreach (string path in Directory.EnumerateFileSystemEntries(source)) {
                CheckStop();
                Account(path);
                var name = Path.GetFileName(path);
                if (Same(name, ".git") || name.TrimEnd(' ', '.') != name || name.Contains(":")) throw new InvalidDataException();
                string target = Path.Combine(destination, name);
                if (Directory.Exists(path)) { Collect(path, target, changes); continue; }
                string original;
                before.TryGetValue(path, out original);
                before.Remove(path);
                if (Digest(path) == original) continue;
                int order = Order(Suffix(path, script ? work : git).Replace('\\', '/'));
                changes.Add(new Change { From = path, To = target, Original = original, Order = order });
            }
        }
        void CheckBranch() {
            if (script) return;
            string head = Path.Combine(req.gitDirectory, "HEAD");
            Files.CheckPath(head, false, true);
            if (req.branch == null || !req.branch.StartsWith("refs/heads/", StringComparison.Ordinal)
                || req.branch.Contains("..") || File.ReadAllText(head).Trim() != "ref: " + req.branch)
                throw new InvalidDataException("branch");
        }
        public void Publish() {
            if (!script && req.branch == null) return;
            CheckBranch();
            var changes = new List<Change>();
            entries = 0; bytes = 0;
            Collect(script ? work : git, script ? req.directory : req.commonDirectory, changes);
            if (before.Count != 0) throw new InvalidDataException("deletion");
            changes.Sort((a, b) => a.Order.CompareTo(b.Order));
            try {
                // 先领取锁并复核全部原件，最后才推进已绑定分支。绝不覆盖别人的锁文件。
                foreach (var change in changes) {
                    CheckStop();
                    Files.CheckPath(change.To, true, true);
                    Directory.CreateDirectory(Path.GetDirectoryName(change.To));
                    var temp = change.To + (script ? ".mv-" + Guid.NewGuid().ToString("N") : ".lock");
                    using (var dest = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                        change.Temp = temp;
                        using (var file = File.OpenRead(change.From)) {
                            Files.CheckHandle(file.SafeFileHandle, change.From, true);
                            CopyBlocks(file, dest);
                        }
                        dest.Flush(true);
                    }
                    bool exists = Files.CheckPath(change.To, true, true);
                    if ((exists ? Digest(change.To) : null) != change.Original) throw new IOException("conflict");
                }
                CheckBranch();
                // 进入最终发布前最后检查一次；发布中途不能因取消留下半套引用。
                CheckStop();
                foreach (var change in changes) {
                    if (Files.Publish(change.Temp, change.To, change.Original != null) != 0) throw new IOException("publish");
                    change.Temp = null;
                }
            } finally {
                foreach (var change in changes) if (change.Temp != null) File.Delete(change.Temp);
            }
        }
        static void RemoveDirectory(string directory) {
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) == 0) {
                foreach (var path in Directory.EnumerateFileSystemEntries(directory)) {
                    var attrs = File.GetAttributes(path);
                    if ((attrs & FileAttributes.Directory) != 0) RemoveDirectory(path);
                    else {
                        if ((attrs & FileAttributes.ReparsePoint) == 0) File.SetAttributes(path, FileAttributes.Normal);
                        File.Delete(path);
                    }
                }
            }
            Directory.Delete(directory);
        }
        public void Dispose() { if (Directory.Exists(root)) RemoveDirectory(root); }
    }
}
