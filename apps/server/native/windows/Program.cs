using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Web.Script.Serialization;

namespace Multivac.Host {
    internal sealed class Request {
        public string program { get; set; }
        public string[] args { get; set; }
        public string directory { get; set; }
        public Dictionary<string,string> env { get; set; }
        public string command { get; set; }
        public int graceMillis { get; set; }
        public int parentPid { get; set; }
        public string log { get; set; }
        public string receipt { get; set; }
        public string token { get; set; }
        public long? maxBytes { get; set; }
        public long? timeoutMillis { get; set; }
        public string path { get; set; }
        public string target { get; set; }
        public string[] write { get; set; }
        public int inputLength { get; set; }
        public string gitDirectory { get; set; }
        public string commonDirectory { get; set; }
        public string branch { get; set; }
        public string[] read { get; set; }
    }

    // 不用 StreamReader 预读，头之后仍可能是二进制输入、stdio 正文或停止通知。
    internal sealed partial class Supervisor {
        static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 4194304 };
        readonly Stream input = Console.OpenStandardInput();
        Request ReadRequest() {
            using (var data = new MemoryStream()) {
                while (data.Length <= 4194304) {
                    int b = input.ReadByte();
                    if (b < 0) throw new EndOfStreamException();
                    if (b == 10) return json.Deserialize<Request>(Utf8.GetString(data.ToArray()));
                    data.WriteByte((byte)b);
                }
            }
            throw new InvalidDataException();
        }
        int Dispatch(string[] args) {
            string mode = args[0];
            if (mode == "terminal" || mode == "terminal-stop") return Terminal.Run(mode, args);
            if (mode == "open-file" || mode == "reveal-file" || mode == "reveal-directory")
                return Files.Show(mode, args[1]);
            if (mode == "restricted") return Restricted(ReadRequest());
            if (mode == "stdio-stop") return StopStdio(args[1], Int32.Parse(args[2]));
            if (mode == "stdio") return Stdio(ReadRequest());
            if (mode == "bash") return Bash(ReadRequest());
            return Files.Handle(mode, ReadRequest());
        }
        [STAThread]
        public static int Main(string[] args) {
            var host = new Supervisor();
            int result;
            try { result = host.Dispatch(args); }
            catch (Exception e) {
                // 不输出命令、路径、环境或凭据。
                Console.Error.WriteLine("Multivac host: " + e.GetType().Name + " (" + e.HResult + ")");
                result = 125;
            }
            return result;
        }
    }
}
