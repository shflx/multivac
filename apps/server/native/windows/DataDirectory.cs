using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace Multivac.Host {
    // 只为当前用户的空白默认数据目录提供一次性初始化。其他私密目录始终只校验。
    internal static class DataDirectory {
        const int UnsafeDirectory = 18, NeedsConfirmation = 19;
        const uint OwnerAndDacl = 5, ProtectedDacl = 0x80000004;

        [DllImport("advapi32.dll", SetLastError=true)]
        static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint parts, byte[] data, uint length, out uint needed);
        [DllImport("advapi32.dll", SetLastError=true)]
        static extern bool SetKernelObjectSecurity(SafeFileHandle handle, uint parts, byte[] data);

        // 只去掉继承的第三方只读项。保留用户、系统和管理员原有的权限，不增加授权。
        internal static byte[] InitialPermissions(RawSecurityDescriptor descriptor, SecurityIdentifier user) {
            var acl = descriptor.DiscretionaryAcl;
            if (!user.Equals(descriptor.Owner) || acl == null ||
                (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0) return null;
            const AceFlags inherit = AceFlags.ContainerInherit | AceFlags.ObjectInherit;
            const int readable = (int)(FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);
            bool full = false, extra = false;
            var result = new RawAcl(acl.Revision, acl.Count);
            foreach (GenericAce entry in acl) {
                var rule = entry as CommonAce;
                if (rule == null || rule.AceType != AceType.AccessAllowed || !rule.IsInherited) return null;
                var sid = rule.SecurityIdentifier;
                if (!user.Equals(sid) && !sid.IsWellKnown(WellKnownSidType.LocalSystemSid) &&
                    !sid.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) {
                    if ((rule.AccessMask & ~readable) != 0) return null;
                    extra = true;
                    continue;
                }
                var copy = rule.Copy();
                copy.AceFlags &= ~AceFlags.Inherited;
                if (user.Equals(sid) && copy.AceFlags == inherit && rule.AccessMask == (int)FileSystemRights.FullControl) full = true;
                result.InsertAce(result.Count, copy);
            }
            if (!full || !extra) return null;
            var secured = new RawSecurityDescriptor(ControlFlags.DiscretionaryAclPresent |
                ControlFlags.DiscretionaryAclProtected | ControlFlags.SelfRelative, user, null, null, result);
            byte[] bytes = new byte[secured.BinaryLength];
            secured.GetBinaryForm(bytes, 0);
            return bytes;
        }

        public static int Prepare(string path, bool confirmed) {
            try { Files.PrivateDirectory(path); return 0; }
            catch (UnauthorizedAccessException) { }
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            if (String.IsNullOrEmpty(home) || !String.Equals(path, Path.Combine(home, ".multivac"),
                StringComparison.OrdinalIgnoreCase)) return UnsafeDirectory;
            Files.CheckPath(path, false, false);
            // 阻止目录替换，确认后重新按同一个句柄读取并收紧 DACL，不递归修改文件。
            const uint read = 0x20080, writeDacl = 0x40000;
            using (var handle = Files.CreateFileW(path, confirmed ? read | writeDacl : read, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
                if (handle.IsInvalid) return UnsafeDirectory;
                Files.CheckHandle(handle, path, false);
                uint length;
                var data = new byte[128 * 1024];
                if (!GetKernelObjectSecurity(handle, OwnerAndDacl, data, (uint)data.Length, out length)) return UnsafeDirectory;
                byte[] permissions = InitialPermissions(new RawSecurityDescriptor(data, 0), WindowsIdentity.GetCurrent().User);
                if (permissions == null) return UnsafeDirectory;
                using (var entries = Directory.EnumerateFileSystemEntries(path).GetEnumerator()) {
                    if (entries.MoveNext()) return UnsafeDirectory;
                }
                if (!confirmed) return NeedsConfirmation;
                Files.CheckHandle(handle, path, false);
                if (!SetKernelObjectSecurity(handle, ProtectedDacl, permissions)) return UnsafeDirectory;
                Files.PrivateDirectory(path);
                return 0;
            }
        }
    }
}
