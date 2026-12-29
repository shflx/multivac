using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace Multivac.Host {
    // 每次操作创建独立、无网络等额外能力的低权限 AppContainer。
    // 只给受控副本授予容器 SID 权限，绝不修改用户仓库、工具链或原目录的 ACL。
    internal sealed class Container : IDisposable {
        [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern int CreateAppContainerProfile(string name, string display, string description,
            IntPtr capabilities, int count, out IntPtr sid);
        [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern int DeleteAppContainerProfile(string name);
        [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, int revision, out IntPtr descriptor, IntPtr size);
        [DllImport("advapi32.dll", SetLastError=true)]
        static extern bool GetSecurityDescriptorSacl(IntPtr descriptor, out bool present, out IntPtr acl, out bool defaulted);
        [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
        static extern uint SetNamedSecurityInfoW(string path, int type, uint flags, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);
        [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);

        readonly string name = "Multivac.Job." + Guid.NewGuid().ToString("N");
        IntPtr sid;
        public Container() {
            Marshal.ThrowExceptionForHR(CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out sid));
            if (sid == IntPtr.Zero) throw new UnauthorizedAccessException();
        }
        public void Restrict(ProcessAttributes attributes) {
            // SECURITY_CAPABILITIES 由两个指针、两个 DWORD 构成，不附加任何 capability。
            int bytes = 2 * IntPtr.Size + 8;
            IntPtr data = attributes.Allocate(bytes);
            Marshal.WriteIntPtr(data, sid);
            Marshal.WriteIntPtr(data, IntPtr.Size, IntPtr.Zero);
            Marshal.WriteInt64(data, 2 * IntPtr.Size, 0);
            attributes.Add(0x20009, data, bytes);
            attributes.UInt(0x2000f, 1); // 不继承 ALL APPLICATION PACKAGES 的授权。
            attributes.UInt(0x2000e, 1); // 禁止创建子进程。
        }
        public void Grant(string directory, bool write, bool inherit) {
            var acl = Directory.GetAccessControl(directory);
            var rights = write ? FileSystemRights.Modify : FileSystemRights.ReadAndExecute;
            acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), rights,
                inherit ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit : InheritanceFlags.None,
                PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(directory, acl);
            if (!write) return;
            IntPtr descriptor;
            Job.Check(ConvertStringSecurityDescriptorToSecurityDescriptorW("S:(ML;OICI;NW;;;LW)", 1, out descriptor, IntPtr.Zero));
            try {
                bool present, defaulted;
                IntPtr sacl;
                Job.Check(GetSecurityDescriptorSacl(descriptor, out present, out sacl, out defaulted));
                if (!present || SetNamedSecurityInfoW(directory, 1, 16, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl) != 0)
                    throw new UnauthorizedAccessException();
            } finally { LocalFree(descriptor); }
        }
        public void Dispose() {
            if (sid == IntPtr.Zero) return;
            FreeSid(sid);
            sid = IntPtr.Zero;
            Marshal.ThrowExceptionForHR(DeleteAppContainerProfile(name));
        }
    }
}
