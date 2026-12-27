using System;
using System.IO;
using System.Runtime.InteropServices;

namespace Multivac.Host {
    // IFileOperation 按 vtable 顺序声明。未用的方法只占位，回调中的 IShellItem 由 Shell 持有。
    [ComImport, Guid("947AAB5F-0A5C-4C13-B4D6-4BF7836FC9F8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOperation {
        void Advise(); void Unadvise();
        void SetOperationFlags(uint flags);
        void SetProgressMessage(); void SetProgressDialog(); void SetProperties(); void SetOwnerWindow();
        void ApplyPropertiesToItem(); void ApplyPropertiesToItems(); void RenameItem(); void RenameItems();
        void MoveItem(); void MoveItems(); void CopyItem(); void CopyItems();
        void DeleteItem(IntPtr item, [MarshalAs(UnmanagedType.Interface)] IProgress sink);
        void DeleteItems(); void NewItem();
        void PerformOperations();
        void GetAnyOperationsAborted([MarshalAs(UnmanagedType.Bool)] out bool aborted);
    }

    [ComVisible(true), Guid("04B0F1A7-9490-44BC-96E1-4296A31252E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IProgress {
        [PreserveSig] int StartOperations();
        [PreserveSig] int FinishOperations(int result);
        [PreserveSig] int PreRenameItem(uint flags, IntPtr item, IntPtr name);
        [PreserveSig] int PostRenameItem(uint flags, IntPtr item, IntPtr name, int hr, IntPtr target);
        [PreserveSig] int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
        [PreserveSig] int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr target);
        [PreserveSig] int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name);
        [PreserveSig] int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr target);
        [PreserveSig] int PreDeleteItem(uint flags, IntPtr item);
        [PreserveSig] int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr target);
        [PreserveSig] int PreNewItem(uint flags, IntPtr folder, IntPtr name);
        [PreserveSig] int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attrs, int hr, IntPtr target);
        [PreserveSig] int UpdateProgress(uint total, uint done);
        [PreserveSig] int ResetTimer();
        [PreserveSig] int PauseTimer();
        [PreserveSig] int ResumeTimer();
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class Recycle : IProgress {
        const int Abort = unchecked((int)0x80004004);
        bool recycled;
        [DllImport("shell32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
        static extern void SHCreateItemFromParsingName(string path, IntPtr bind, ref Guid id, out IntPtr item);
        public static void Move(string path) {
            Files.CheckPath(path, false, true);
            if (!Directory.Exists(path) || path.Length <= 3) throw new DirectoryNotFoundException();
            var id = new Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE");
            var type = Type.GetTypeFromCLSID(new Guid("3AD05575-8857-4850-9277-11B85BDB8E09"), true);
            var operation = (IFileOperation)Activator.CreateInstance(type);
            IntPtr item = IntPtr.Zero;
            try {
                SHCreateItemFromParsingName(path, IntPtr.Zero, ref id, out item);
                // FOFX_RECYCLEONDELETE | FOFX_EARLYFAILURE | FOF_ALLOWUNDO | FOF_NO_UI | FOF_WANTNUKEWARNING
                operation.SetOperationFlags(0x80000 | 0x100000 | 0x40 | 0x614 | 0x4000);
                var sink = new Recycle();
                operation.DeleteItem(item, sink);
                operation.PerformOperations();
                bool aborted;
                operation.GetAnyOperationsAborted(out aborted);
                if (aborted || !sink.recycled) throw new IOException("recycle");
            } finally {
                if (item != IntPtr.Zero) Marshal.Release(item);
                Marshal.FinalReleaseComObject(operation);
            }
        }
        // Shell 若试图退化为永久删除，在实际操作前取消，不再调用其他删除 API。
        public int PreDeleteItem(uint flags, IntPtr item) { return (flags & 0x80) != 0 ? 0 : Abort; }
        public int PostDeleteItem(uint flags, IntPtr item, int hr, IntPtr target) {
            recycled = hr >= 0 && target != IntPtr.Zero;
            return 0;
        }
        public int StartOperations() { return 0; }
        public int FinishOperations(int result) { return 0; }
        public int PreRenameItem(uint flags, IntPtr item, IntPtr name) { return Abort; }
        public int PostRenameItem(uint flags, IntPtr item, IntPtr name, int hr, IntPtr target) { return 0; }
        public int PreMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return Abort; }
        public int PostMoveItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr target) { return 0; }
        public int PreCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name) { return Abort; }
        public int PostCopyItem(uint flags, IntPtr item, IntPtr folder, IntPtr name, int hr, IntPtr target) { return 0; }
        public int PreNewItem(uint flags, IntPtr folder, IntPtr name) { return Abort; }
        public int PostNewItem(uint flags, IntPtr folder, IntPtr name, IntPtr template, uint attrs, int hr, IntPtr target) { return 0; }
        public int UpdateProgress(uint total, uint done) { return 0; }
        public int ResetTimer() { return 0; }
        public int PauseTimer() { return 0; }
        public int ResumeTimer() { return 0; }
    }
}
