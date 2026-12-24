using System;
using System.Diagnostics;
using System.IO;
using System.Text;

static class ProbeLauncher
{
    static string Quote(string argument)
    {
        var quoted = new StringBuilder();
        int slashes = 0;
        quoted.Append('"');
        foreach (char character in argument)
        {
            if (character == '\\') { slashes++; continue; }
            quoted.Append('\\', character == '"' ? 2 * slashes + 1 : slashes);
            quoted.Append(character);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }

    static int Main(string[] arguments)
    {
        var start = new ProcessStartInfo
        {
            FileName = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "electron.exe")),
            Arguments = string.Join(" ", Array.ConvertAll(arguments, Quote)),
            UseShellExecute = false
        };
        start.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
        if (arguments.Length > 0 && Path.GetFileName(arguments[0]) == "npm-cli.js")
        {
            var version = File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "electron-version.txt")).Trim();
            start.EnvironmentVariables["npm_config_runtime"] = "electron";
            start.EnvironmentVariables["npm_config_target"] = version;
            start.EnvironmentVariables["npm_config_disturl"] = "https://electronjs.org/headers";
            start.EnvironmentVariables["npm_package_config_node_gyp_target"] = version;
            start.EnvironmentVariables["npm_package_config_node_gyp_dist_url"] = "https://electronjs.org/headers";
        }
        using (var process = Process.Start(start))
        {
            process.WaitForExit();
            return process.ExitCode;
        }
    }
}
