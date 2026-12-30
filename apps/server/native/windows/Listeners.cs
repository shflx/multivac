using System;
using System.Runtime.InteropServices;

namespace Multivac.Host {
    internal static class Listeners {
        [DllImport("iphlpapi.dll")]
        static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int tableClass, int reserved);
        // MIB_TCPROW_OWNER_PID 和 MIB_TCP6ROW_OWNER_PID 的长度、地址及端口偏移不同。
        static int? Lookup(Job job, bool v6) {
            int size = 0, family = v6 ? 23 : 2, stride = v6 ? 56 : 24;
            const int ListenersOnly = 3;
            if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, ListenersOnly, 0) != 122 ||
                size < 4 || size > 16 * 1024 * 1024) return null;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                if (GetExtendedTcpTable(buffer, ref size, false, family, ListenersOnly, 0) != 0) return null;
                int count = Marshal.ReadInt32(buffer);
                if (count > (size - 4) / stride) return null;
                for (int i = 0; i < count; i++) {
                    var row = IntPtr.Add(buffer, 4 + i * stride);
                    if (v6) {
                        if (Marshal.ReadInt64(row, 0) != 0 || Marshal.ReadInt32(row, 8) != 0 ||
                            Marshal.ReadInt32(row, 12) != 0x01000000) continue;
                    } else if (Marshal.ReadInt32(row, 4) != 0x0100007f) continue;
                    if (!job.Contains(Marshal.ReadInt32(row, stride - 4))) continue;
                    int offset = v6 ? 20 : 8;
                    return 256 * Marshal.ReadByte(row, offset) + Marshal.ReadByte(row, offset + 1);
                }
                return null;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        public static int? Port(Job job) { return Lookup(job, false) ?? Lookup(job, true); }
    }
}
