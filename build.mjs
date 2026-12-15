import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const buildDir = path.join(root, "build");
const distDir = path.join(root, "dist");
const bundle = path.join(buildDir, "sea-bundle.cjs");
const blob = path.join(buildDir, "sea-prep.blob");
const output = path.join(distDir, "promptx-win-x64.exe");
const settingsSource = path.join(root, "native", "PromptXSettings.cs");
const settingsOutput = path.join(distDir, "PromptX-Settings.exe");
const frameworkCompiler = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: false });
  if (result.status !== 0) throw new Error(`${command} failed with exit code ${result.status}`);
}

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

if (!process.argv.includes("--settings-only")) buildService();

function buildService() {
  run(process.execPath, [
    path.join(root, "node_modules", "esbuild", "bin", "esbuild"),
    "bin/promptx.mjs",
    "--bundle",
    "--platform=node",
    "--format=cjs",
    `--outfile=${bundle}`
  ]);

  const seaConfig = path.join(buildDir, "sea-config.json");
  fs.writeFileSync(seaConfig, JSON.stringify({
    main: bundle,
    output: blob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false
  }, null, 2));

  run(process.execPath, ["--experimental-sea-config", seaConfig]);
  fs.copyFileSync(process.execPath, output);

  const postjectBin = path.join(root, "node_modules", "postject", "dist", "cli.js");
  const executableBytes = fs.readFileSync(output).toString("latin1");
  const sentinel = executableBytes.match(/NODE_SEA_FUSE_[A-Za-z0-9]+/)?.[0];
  if (!sentinel) throw new Error("Could not find the Node SEA sentinel in the current Node executable");
  run(process.execPath, [postjectBin, output, "NODE_SEA_BLOB", blob, "--sentinel-fuse", sentinel, "--overwrite"]);
  console.log(`Built ${output}`);
}

if (process.platform === "win32" && fs.existsSync(frameworkCompiler)) {
  const gatewayVersion = path.join(buildDir, "gateway-version.txt");
  fs.writeFileSync(gatewayVersion, JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  run(frameworkCompiler, [
    "/resource:" + gatewayVersion + ",gateway-version.txt",
    "/nologo", "/target:winexe", "/platform:x64", "/optimize+", `/out:${settingsOutput}`,
    "/codepage:65001", "/reference:System.Xaml.dll", "/reference:System.Net.Http.dll", "/reference:System.Web.Extensions.dll",
    ...["WindowsBase", "PresentationCore", "PresentationFramework"].map(lib => "/reference:" + path.join(path.dirname(frameworkCompiler), "WPF", lib + ".dll")),
    "/win32icon:" + path.join(root, "native", "PromptX.ico"),
    ...["Settings.xaml", "mark.png", "banner.png"].map(name => "/resource:" + path.join(root, "native", name) + "," + name),
    settingsSource, "/reference:Microsoft.CSharp.dll",
    path.join(root, "native", "DesktopInstall.cs"),
    path.join(root, "native", "PromptXUninstall.cs"),
    path.join(root, "native", "PromptXUpdate.cs")
  ]);
  console.log(`Built ${settingsOutput}`);
} else if (process.argv.includes("--settings-only")) {
  throw new Error("The Windows .NET Framework compiler is required for the desktop build");
}
