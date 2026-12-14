import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(fileURLToPath(import.meta.url));
const compiler = path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
const output = path.resolve(root, "../PromptX-Setup-0.5.8-Windows-x64.exe");
const payloads = [
  ["promptx-win-x64.exe", "promptx.exe.gz"],
  ["PromptX-Settings.exe", "PromptX-Settings.exe.gz"]
];
mkdirSync(path.join(root, "build"), { recursive: true });
for (const [source, target] of payloads) {
  const data = readFileSync(path.join(root, "dist", source));
  writeFileSync(path.join(root, "build", target), gzipSync(data, { level: 9 }));
}

const result = spawnSync(compiler, [
  "/nologo", "/target:winexe", "/platform:x64", "/optimize+", "/codepage:65001", "/out:" + output,
  "/win32icon:native/PromptX.ico", "/reference:System.Xaml.dll", "/reference:System.Web.Extensions.dll",
  "/reference:Microsoft.CSharp.dll",
  ...["WindowsBase", "PresentationCore", "PresentationFramework"].map(name =>
    "/reference:" + path.join(path.dirname(compiler), "WPF", name + ".dll")),
  ...["Setup.xaml", "mark.png", "banner.png"].map(name => "/resource:native/" + name + "," + name),
  ...payloads.map(([, name]) => "/resource:build/" + name + "," + name),
  path.join(root, "native", "PromptXSetup.cs")
], { cwd: root, stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error("Windows installer build failed");
process.stdout.write("Built " + output + "\n");
