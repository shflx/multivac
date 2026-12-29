using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace Multivac.Host {
    internal static class Files {
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool MoveFileExW(string from, string to, uint flags);
        // 只发布已同步并关闭的同目录临时文件。禁止跨卷复制，独占模式由系统裁定并发冲突。
        public static int Publish(string from, string to, bool replace) {
            const uint WriteThrough = 8, ReplaceExisting = 1;
            if (!String.Equals(Path.GetDirectoryName(from), Path.GetDirectoryName(to), StringComparison.Ordinal)
                || String.Equals(from, to, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            CheckPath(from, false, true);
            CheckPath(to, true, true);
            if (!File.Exists(from) || Directory.Exists(to)) throw new InvalidDataException();
            if (MoveFileExW(from, to, WriteThrough | (replace ? ReplaceExisting : 0))) return 0;
            int code = Marshal.GetLastWin32Error();
            if (!replace && (code == 80 || code == 183)) return 17;
            throw new System.ComponentModel.Win32Exception(code);
        }
        [DllImport("shell32.dll", CharSet=CharSet.Unicode)] static extern IntPtr ILCreateFromPathW(string path);
        [DllImport("shell32.dll")] static extern int SHOpenFolderAndSelectItems(IntPtr item, uint count, IntPtr children, uint flags);
        [DllImport("shell32.dll")] static extern void ILFree(IntPtr item);
        public static int Show(string mode, string path) {
            CheckPath(path, false, true);
            if (mode == "reveal-file") {
                if (!File.Exists(path)) throw new FileNotFoundException();
                IntPtr item = ILCreateFromPathW(path);
                if (item == IntPtr.Zero) throw new IOException();
                try { Marshal.ThrowExceptionForHR(SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0)); }
                finally { ILFree(item); }
            } else {
                if ((mode == "open-file" && !File.Exists(path)) || (mode == "reveal-directory" && !Directory.Exists(path)))
                    throw new FileNotFoundException();
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo {
                    FileName = path, UseShellExecute = true, Verb = mode == "open-file" ? "open" : "explore"
                });
            }
            return 0;
        }
        static readonly SecurityIdentifier Current = WindowsIdentity.GetCurrent().User;
        [StructLayout(LayoutKind.Sequential, Pack=4)]
        struct FileInfo {
            public uint Attributes;
            public long Created, Accessed, Written;
            public uint Volume, SizeHigh, SizeLow, Links, IdHigh, IdLow;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        internal static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);

        public static void CheckAttributes(uint attributes) {
            // 重解析点、离线文件、打开或读取时才下载的云占位文件。
            if ((attributes & (0x400 | 0x1000 | 0x40000 | 0x400000)) != 0) throw new InvalidDataException("attributes");
        }
        public static void CheckHandle(SafeFileHandle handle, string path, bool singleLink) {
            FileInfo info;
            if (!GetFileInformationByHandle(handle, out info)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            CheckAttributes(info.Attributes);
            if (singleLink && (info.Attributes & 16) == 0 && info.Links != 1) throw new InvalidDataException("link");
            var actual = new StringBuilder(Math.Max(512, path.Length+6));
            uint count = GetFinalPathNameByHandleW(handle, actual, (uint)actual.Capacity, 0);
            if (count == 0 || count >= actual.Capacity ||
                !String.Equals(actual.ToString(), @"\\?\" + path, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("alias");
        }

        // 使用现有组件的句柄逐层验证，拒绝重解析、离线占位、网络卷和 8.3 短名。
        public static bool CheckPath(string path, bool allowMissing, bool singleLink) {
            if (String.IsNullOrEmpty(path) || path.Length < 3 || path[1] != ':' || path[2] != '\\' ||
                path.IndexOf(':', 2) >= 0 || !String.Equals(Path.GetFullPath(path), path, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("path");
            string current = path.Substring(0, 3);
            var drive = new DriveInfo(current);
            if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS")
                throw new InvalidDataException("volume");
            foreach (var item in path.Substring(3).Split(new [] {'\\'}, StringSplitOptions.RemoveEmptyEntries)) {
                current = Path.Combine(current, item);
                using (var handle = CreateFileW(current, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
                    if (handle.IsInvalid) {
                        int code = Marshal.GetLastWin32Error();
                        if (allowMissing && (code == 2 || code == 3)) return false;
                        throw new System.ComponentModel.Win32Exception(code);
                    }
                    CheckHandle(handle, current, singleLink);
                }
            }
            return true;
        }
        public static DirectorySecurity PrivateAcl() {
            var acl = new DirectorySecurity();
            acl.SetOwner(Current);
            acl.SetAccessRuleProtection(true, false);
            acl.AddAccessRule(new FileSystemAccessRule(Current, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            return acl;
        }
        static void VerifyAcl(FileSystemSecurity acl, bool directory) {
            if (!Current.Equals(acl.GetOwner(typeof(SecurityIdentifier)))) throw new UnauthorizedAccessException();
            bool user = false;
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                if (rule.AccessControlType != AccessControlType.Allow) continue;
                var sid = (SecurityIdentifier)rule.IdentityReference;
                if (!Current.Equals(sid) && !sid.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                    !sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) throw new UnauthorizedAccessException();
                if (Current.Equals(sid) && (!directory ||
                    (rule.InheritanceFlags == (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit) &&
                     rule.PropagationFlags == PropagationFlags.None))) user = true;
            }
            if (!user) throw new UnauthorizedAccessException();
        }
        public static void PrivateDirectory(string path) {
            if (path.Length <= 3) throw new UnauthorizedAccessException();
            if (!CheckPath(path, true, false)) Directory.CreateDirectory(path, PrivateAcl());
            CheckPath(path, false, false);
            VerifyAcl(Directory.GetAccessControl(path), true);
        }
        public static int Handle(string mode, Request request) {
            string path = request.path;
            switch (mode) {
                case "publish-exclusive":
                case "publish-replace":
                    return Publish(path, request.target, mode == "publish-replace");
                case "private-directory":
                    PrivateDirectory(path);
                    break;
                case "data-directory":
                case "initialize-empty-data-directory":
                    return DataDirectory.Prepare(path, mode == "initialize-empty-data-directory");
                case "private-file":
                    CheckPath(path, false, true);
                    VerifyAcl(File.GetAccessControl(path), false);
                    break;
                case "path":
                    CheckPath(path, true, true);
                    break;
                case "snapshot":
                    foreach (var item in request.read) CheckPath(item, false, true);
                    break;
                case "recycle":
                    Recycle.Move(path);
                    break;
                default: throw new ArgumentException("operation");
            }
            return 0;
        }
    }
}
