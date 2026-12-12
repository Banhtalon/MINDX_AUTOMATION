/**
 * MINDX AUTOMATION BOT - DEMO DAY MULTI-MODE PYTHON RUNNER & ENV MANAGER
 * Supports 4 Python execution modes for MindX Demo Day:
 * - `PYTHON_STREAMLIT`: runs Streamlit on a free loopback `127.0.0.1` port and waits for `/_stcore/health`
 * - `PYTHON_WEB`: runs FastAPI/Uvicorn, Flask, or Gradio on loopback `127.0.0.1` and waits for HTTP < 500
 * - `PYTHON_CONSOLE`: launches a visible interactive UTF-8 console window via env-only temp runner (zero shell injection)
 * - `PYTHON`: launches desktop GUI apps (PyQt6/PyQt5/PySide6/Tkinter/CustomTkinter/Pygame) with early crash detection
 *
 * Security invariants:
 * - NEVER executes any Python interpreter or `.venv` located inside a student folder.
 * - NEVER leaks secret env vars (`TEACHING_PASSWORD`, `LMS_PASSWORD`, `GEMINI_API_KEY`, etc.) to child processes.
 * - NEVER builds shell command strings containing untrusted student paths (`shell: false` + env-var passing).
 * - NEVER mutates student folders (`PYTHONDONTWRITEBYTECODE=1` and `PYTHONPYCACHEPREFIX` in `os.tmpdir()`).
 * - Strictly allowlists pip package installs via `ALLOWED_DEMO_PYTHON_PACKAGES`.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { isSensitiveSecretFile } from "../local-files/spck-scanner";
import { isStreamlitSourceCode } from "../local-files/spck-streamlit-screenshotter";
import { taskQueue } from "../queue/task-queue";
import { assertPathAllowed, isPathAllowed } from "../security/path-allowlist";
import { redactSecrets } from "../security/secret-redactor";

export type PythonRunKind =
  | "PYTHON"
  | "PYTHON_STREAMLIT"
  | "PYTHON_WEB"
  | "PYTHON_CONSOLE";

export const ALLOWED_DEMO_PYTHON_PACKAGES: Record<string, string> = {
  pyqt6: "PyQt6",
  pyqt5: "PyQt5",
  pyside6: "PySide6",
  streamlit: "streamlit",
  fastapi: "fastapi",
  uvicorn: "uvicorn",
  flask: "flask",
  gradio: "gradio",
  pandas: "pandas",
  numpy: "numpy",
  matplotlib: "matplotlib",
  sklearn: "scikit-learn",
  "scikit-learn": "scikit-learn",
  pil: "pillow",
  pillow: "pillow",
  cv2: "opencv-python",
  "opencv-python": "opencv-python",
  pygame: "pygame",
  customtkinter: "customtkinter",
  requests: "requests",
  dotenv: "python-dotenv",
  "python-dotenv": "python-dotenv",
  google: "google-genai",
  "google-genai": "google-genai",
  pydantic: "pydantic",
  bs4: "beautifulsoup4",
  beautifulsoup4: "beautifulsoup4",
  yaml: "pyyaml",
  pyyaml: "pyyaml",
  openpyxl: "openpyxl",
  scipy: "scipy",
  seaborn: "seaborn",
};

const RECOMMENDED_DEMO_PYTHON_PACKAGES = [
  "PyQt6",
  "streamlit",
  "fastapi",
  "uvicorn",
  "flask",
  "pandas",
  "numpy",
  "matplotlib",
  "pillow",
  "pygame",
  "customtkinter",
  "requests",
];

const SKIP_PYTHON_SCAN_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".vscode",
  ".idea",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  "node_modules",
  "dist",
  "build",
  "site-packages",
  "_spck_app_shots",
  "_spck_owner_uploads",
  "_spck_youtube_frames",
  "_spck_prev_backup",
  "_spck_temp",
  "_portal_backups",
]);

const SAFE_OS_ENV_ALLOWLIST = new Set([
  "PATH",
  "Path",
  "SYSTEMROOT",
  "SystemRoot",
  "SYSTEMDRIVE",
  "SystemDrive",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "TEMP",
  "TMP",
  "LOCALAPPDATA",
  "APPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATHEXT",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "COMMONPROGRAMFILES",
  "CommonProgramFiles",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "HOME",
  "LANG",
  "LC_ALL",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
]);

const FORBIDDEN_ENV_KEY_REGEX =
  /(?:PASSWORD|PASS|SECRET|TOKEN|API_KEY|PRIVATE_KEY|COOKIE|AUTH|CREDENTIAL|TEACHING|LMS|GEMINI|GITHUB|OPENAI|ANTHROPIC|GOOGLE_API)/i;

const FALLBACK_STDLIB_MODULES = new Set([
  "__future__",
  "_thread",
  "abc",
  "aifc",
  "argparse",
  "array",
  "ast",
  "asyncio",
  "atexit",
  "base64",
  "bdb",
  "binascii",
  "bisect",
  "builtins",
  "bz2",
  "calendar",
  "cgi",
  "cgitb",
  "chunk",
  "cmath",
  "cmd",
  "code",
  "codecs",
  "codeop",
  "collections",
  "colorsys",
  "compileall",
  "concurrent",
  "configparser",
  "contextlib",
  "contextvars",
  "copy",
  "copyreg",
  "cProfile",
  "csv",
  "ctypes",
  "curses",
  "dataclasses",
  "datetime",
  "dbm",
  "decimal",
  "difflib",
  "dis",
  "doctest",
  "email",
  "encodings",
  "ensurepip",
  "enum",
  "errno",
  "faulthandler",
  "fcntl",
  "filecmp",
  "fileinput",
  "fnmatch",
  "fractions",
  "ftplib",
  "functools",
  "gc",
  "getopt",
  "getpass",
  "gettext",
  "glob",
  "graphlib",
  "grp",
  "gzip",
  "hashlib",
  "heapq",
  "hmac",
  "html",
  "http",
  "idlelib",
  "imaplib",
  "importlib",
  "inspect",
  "io",
  "ipaddress",
  "itertools",
  "json",
  "keyword",
  "lib2to3",
  "linecache",
  "locale",
  "logging",
  "lzma",
  "mailbox",
  "marshal",
  "math",
  "mimetypes",
  "mmap",
  "modulefinder",
  "msvcrt",
  "multiprocessing",
  "netrc",
  "numbers",
  "operator",
  "optparse",
  "os",
  "pathlib",
  "pdb",
  "pickle",
  "pickletools",
  "pipes",
  "pkgutil",
  "platform",
  "plistlib",
  "poplib",
  "posix",
  "posixpath",
  "pprint",
  "profile",
  "pstats",
  "pty",
  "pwd",
  "py_compile",
  "pyclbr",
  "pydoc",
  "queue",
  "quopri",
  "random",
  "re",
  "readline",
  "reprlib",
  "resource",
  "rlcompleter",
  "runpy",
  "sched",
  "secrets",
  "select",
  "selectors",
  "shelve",
  "shlex",
  "shutil",
  "signal",
  "site",
  "smtplib",
  "socket",
  "socketserver",
  "sqlite3",
  "ssl",
  "stat",
  "statistics",
  "string",
  "stringprep",
  "struct",
  "subprocess",
  "sys",
  "sysconfig",
  "syslog",
  "tabnanny",
  "tarfile",
  "tempfile",
  "termios",
  "test",
  "textwrap",
  "threading",
  "time",
  "timeit",
  "tkinter",
  "token",
  "tokenize",
  "tomllib",
  "trace",
  "traceback",
  "tracemalloc",
  "tty",
  "turtle",
  "turtledemo",
  "types",
  "typing",
  "unicodedata",
  "unittest",
  "urllib",
  "uuid",
  "venv",
  "warnings",
  "wave",
  "weakref",
  "webbrowser",
  "winreg",
  "winsound",
  "wsgiref",
  "xml",
  "xmlrpc",
  "zipapp",
  "zipfile",
  "zipimport",
  "zlib",
  "zoneinfo",
]);

const PYTHON_CLASSIFY_READ_BYTES = 32 * 1024;
const PYTHON_CRASH_WAIT_MS = 1200;
const STREAMLIT_HEALTH_TIMEOUT_MS = 15_000;
const WEB_HEALTH_TIMEOUT_MS = 12_000;
const ENV_CACHE_TTL_MS = 15_000;
const MAX_SCAN_PY_FILES = 200;
const MAX_SCAN_SINGLE_PY_BYTES = 2 * 1024 * 1024;
const PY_COMPILE_TIMEOUT_MS = 5000;
const VENV_CREATE_TIMEOUT_MS = 120_000;
const PIP_INSTALL_TIMEOUT_MS = 240_000;

export interface HostPythonResolution {
  cmd: string;
  prefixArgs: string[];
  source: string;
}

export interface DemoPythonEnvironmentStatus {
  venvExists: boolean;
  venvPythonPath: string;
  systemPythonPath: string | null;
  installedPackages: string[];
  missingRecommendedPackages: string[];
}

export interface StudentPythonImportScanResult {
  pyFilesCount: number;
  requiredImports: string[];
  missingAllowlistedPackages: string[];
  unrecognizedImports: string[];
  syntaxErrors: string[];
}

export interface LaunchPythonSmartParams {
  classId: string;
  studentId: string;
  safeFile: string;
  kind: PythonRunKind;
  registerProcess: (pid: number, fileName: string) => void;
  unregisterProcess: (pid: number) => void;
  stopPrevious: () => void;
  getActiveCount: () => number;
  dryRun?: boolean;
  allowPythonInDryRun?: boolean;
}

export interface PythonSmartLaunchResult {
  ok: boolean;
  kind: PythonRunKind;
  message?: string;
  error?: string;
  openUrl?: string;
  pid?: number;
  dryRun?: boolean;
  activeProcessCount: number;
}

export interface InstallDemoPythonPackagesResult {
  ok: boolean;
  installed: string[];
  rejected: string[];
  createdVenv: boolean;
  venvPythonPath: string;
  message?: string;
  error?: string;
  outputTail?: string;
}

interface InterpreterProbeCacheEntry {
  checkedAtMs: number;
  executable: string | null;
  packages: string[];
  normalizedPackages: Set<string>;
}

const g = globalThis as unknown as {
  __mindxDemoPyInterpCache?: Map<string, InterpreterProbeCacheEntry>;
  __mindxDemoPySystemCache?: { checkedAtMs: number; candidates: Array<{ exe: string; packages: string[]; normalized: Set<string> }> } | null;
  __mindxDemoPyStdlibSet?: Set<string> | null;
};

export function resetDemoPythonCacheForTests(): void {
  g.__mindxDemoPyInterpCache?.clear();
  g.__mindxDemoPySystemCache = null;
  g.__mindxDemoPyStdlibSet = null;
}

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function normalizePyPackageName(name: string): string {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, "-");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isEmergencyStopped(): boolean {
  return (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  );
}

function buildSafeDemoPythonEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {
    NODE_ENV:
      process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test"
        ? process.env.NODE_ENV
        : "production",
  };

  for (const key of Object.keys(process.env)) {
    if (!SAFE_OS_ENV_ALLOWLIST.has(key)) continue;
    if (FORBIDDEN_ENV_KEY_REGEX.test(key)) continue;
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }

  if (!safeEnv.PATH && safeEnv.Path) {
    safeEnv.PATH = safeEnv.Path;
  }

  Object.assign(safeEnv, {
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
  });

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!FORBIDDEN_ENV_KEY_REGEX.test(k)) {
        safeEnv[k] = v;
      }
    }
  }

  return safeEnv;
}

function readFileHeadUtf8(filePath: string, maxBytes = PYTHON_CLASSIFY_READ_BYTES): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function stripPythonCommentsAndDocstrings(source: string): string {
  if (!source) return "";
  const noDocstrings = source
    .replace(/"""[\s\S]*?"""/g, "\n")
    .replace(/'''[\s\S]*?'''/g, "\n");
  return noDocstrings
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, ""))
    .join("\n");
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveVenvDir(): string {
  const override = String(process.env.MINDX_DEMO_PYTHON_VENV_DIR || "").trim();
  if (override) {
    return path.resolve(override);
  }
  return path.resolve(process.cwd(), "data", "streamlit-venv");
}

/**
 * Returns the expected Python executable path inside the bot's isolated demo venv
 * (`data/streamlit-venv`), supporting `MINDX_DEMO_PYTHON_VENV_DIR` for isolated tests.
 */
export function resolveDemoPythonVenvPath(): string {
  const venvDir = resolveVenvDir();
  return path.resolve(
    venvDir,
    process.platform === "win32" ? path.join("Scripts", "python.exe") : path.join("bin", "python")
  );
}

function probePythonInterpreterSync(
  cmd: string,
  prefixArgs: string[]
): { executable: string; packages: string[]; normalized: Set<string> } | null {
  try {
    const script =
      "import sys, json, importlib.metadata as m; " +
      "pkgs = sorted({d.metadata['Name'] for d in m.distributions() if d.metadata and d.metadata.get('Name')}); " +
      "print(json.dumps({'exe': sys.executable, 'pkgs': pkgs}))";

    const res = spawnSync(cmd, [...prefixArgs, "-c", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      timeout: 4500,
      env: buildSafeDemoPythonEnv(),
    });

    if (res.status !== 0 || !res.stdout) return null;
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1];
    if (!lastLine) return null;

    const parsed = JSON.parse(lastLine) as { exe?: string; pkgs?: string[] };
    const exe = String(parsed.exe || "").trim();
    if (!exe || !isRegularNonSymlinkFile(exe)) return null;

    const realExe = fs.realpathSync(exe);
    const pkgs = Array.isArray(parsed.pkgs)
      ? parsed.pkgs.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    const normalized = new Set(pkgs.map(normalizePyPackageName));
    return { executable: realExe, packages: pkgs, normalized };
  } catch {
    return null;
  }
}

function getCachedVenvProbe(): InterpreterProbeCacheEntry {
  const venvPython = resolveDemoPythonVenvPath();
  const key = normalizePathKey(venvPython);
  if (!g.__mindxDemoPyInterpCache) {
    g.__mindxDemoPyInterpCache = new Map();
  }

  const now = Date.now();
  const cached = g.__mindxDemoPyInterpCache.get(key);
  if (cached && now - cached.checkedAtMs < ENV_CACHE_TTL_MS) {
    if (cached.executable && !isRegularNonSymlinkFile(cached.executable)) {
      g.__mindxDemoPyInterpCache.delete(key);
    } else if (!cached.executable && isRegularNonSymlinkFile(venvPython)) {
      g.__mindxDemoPyInterpCache.delete(key);
    } else {
      return cached;
    }
  }

  if (!isRegularNonSymlinkFile(venvPython)) {
    const empty: InterpreterProbeCacheEntry = {
      checkedAtMs: now,
      executable: null,
      packages: [],
      normalizedPackages: new Set(),
    };
    g.__mindxDemoPyInterpCache.set(key, empty);
    return empty;
  }

  const probed = probePythonInterpreterSync(venvPython, []);
  const entry: InterpreterProbeCacheEntry = probed
    ? {
        checkedAtMs: now,
        executable: probed.executable,
        packages: probed.packages,
        normalizedPackages: probed.normalized,
      }
    : {
        checkedAtMs: now,
        executable: null,
        packages: [],
        normalizedPackages: new Set(),
      };

  g.__mindxDemoPyInterpCache.set(key, entry);
  return entry;
}

function getCachedSystemPythonProbes(): Array<{
  exe: string;
  packages: string[];
  normalized: Set<string>;
}> {
  const now = Date.now();
  if (g.__mindxDemoPySystemCache && now - g.__mindxDemoPySystemCache.checkedAtMs < ENV_CACHE_TTL_MS) {
    return g.__mindxDemoPySystemCache.candidates;
  }

  const rawCandidates: Array<{ cmd: string; prefixArgs: string[] }> =
    process.platform === "win32"
      ? [
          { cmd: "python", prefixArgs: [] },
          { cmd: "py", prefixArgs: ["-3.12"] },
          { cmd: "py", prefixArgs: ["-3"] },
        ]
      : [
          { cmd: "python3", prefixArgs: [] },
          { cmd: "python", prefixArgs: [] },
        ];

  const seenExe = new Set<string>();
  const found: Array<{ exe: string; packages: string[]; normalized: Set<string> }> = [];

  for (const cand of rawCandidates) {
    const probed = probePythonInterpreterSync(cand.cmd, cand.prefixArgs);
    if (!probed) continue;
    const exeKey = normalizePathKey(probed.executable);
    if (seenExe.has(exeKey)) continue;
    seenExe.add(exeKey);
    found.push({
      exe: probed.executable,
      packages: probed.packages,
      normalized: probed.normalized,
    });
  }

  g.__mindxDemoPySystemCache = { checkedAtMs: now, candidates: found };
  return found;
}

function getPythonStdlibModules(): Set<string> {
  if (g.__mindxDemoPyStdlibSet) {
    return g.__mindxDemoPyStdlibSet;
  }

  const merged = new Set<string>(FALLBACK_STDLIB_MODULES);
  const venvProbe = getCachedVenvProbe();
  const sysProbes = getCachedSystemPythonProbes();
  const anyExe = venvProbe.executable || sysProbes[0]?.exe;

  if (anyExe) {
    try {
      const res = spawnSync(
        anyExe,
        ["-c", "import sys, json; print(json.dumps(sorted(getattr(sys, 'stdlib_module_names', []))))"],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          windowsHide: true,
          shell: false,
          timeout: 3000,
          env: buildSafeDemoPythonEnv(),
        }
      );
      if (res.status === 0 && res.stdout) {
        const names = JSON.parse(res.stdout.trim()) as string[];
        if (Array.isArray(names)) {
          for (const n of names) {
            if (typeof n === "string" && n) merged.add(n);
          }
        }
      }
    } catch {
      // Fallback set already covers Python 3 stdlib
    }
  }

  g.__mindxDemoPyStdlibSet = merged;
  return merged;
}

/**
 * Classifies a student Python file into one of 4 Demo Day execution modes
 * by reading up to 32 KB (ignoring comments & docstrings).
 */
export function classifyPythonFile(
  filePath: string,
  coursePrefix?: string | null
): PythonRunKind {
  const sample = readFileHeadUtf8(filePath, PYTHON_CLASSIFY_READ_BYTES);
  const codeOnly = stripPythonCommentsAndDocstrings(sample);

  // 1. Streamlit
  if (
    isStreamlitSourceCode(sample) ||
    /\bst\.set_page_config\s*\(/.test(codeOnly)
  ) {
    return "PYTHON_STREAMLIT";
  }

  // 2. Python Web Servers (FastAPI / Uvicorn / Flask / Gradio)
  if (
    /\bFastAPI\s*\(/.test(codeOnly) ||
    /\buvicorn\.run\s*\(/.test(codeOnly) ||
    /\bFlask\s*\(/.test(codeOnly) ||
    /\bgr\.(?:Interface|Blocks|ChatInterface)\s*\(/.test(codeOnly) ||
    /^\s*(?:import\s+(?:[^;\n]*,\s*)?(?:fastapi|flask|gradio)\b|from\s+(?:fastapi|flask|gradio)(?:\.|\s+import))/m.test(
      codeOnly
    )
  ) {
    return "PYTHON_WEB";
  }

  // 3. Desktop GUI (PyQt6 / PyQt5 / PySide6 / Tkinter / CustomTkinter / Pygame)
  if (
    /^\s*(?:import\s+(?:[^;\n]*,\s*)?(?:PyQt6|PyQt5|PySide6|tkinter|customtkinter|pygame)\b|from\s+(?:PyQt6|PyQt5|PySide6|tkinter|customtkinter|pygame)(?:\.|\s+import))/m.test(
      codeOnly
    ) ||
    /\b(?:QApplication|QMainWindow|QWidget|Tk|CTk)\s*\(/.test(codeOnly) ||
    /\bpygame\.init\s*\(/.test(codeOnly) ||
    /\.mainloop\s*\(/.test(codeOnly)
  ) {
    return "PYTHON";
  }

  // 4. Interactive Console (`input(` or PTB/CSB non-GUI script)
  const normPrefix = String(coursePrefix || "").trim().toUpperCase();
  if (
    /\binput\s*\(/.test(codeOnly) ||
    normPrefix.startsWith("PTB") ||
    normPrefix.startsWith("CSB")
  ) {
    return "PYTHON_CONSOLE";
  }

  return "PYTHON";
}

/**
 * Resolves the safest host-controlled Python interpreter for a given `PythonRunKind`:
 * - Checks `data/streamlit-venv` first for `PYTHON_STREAMLIT`/`PYTHON_WEB`, or for `PYTHON` if `PyQt6` is installed there.
 * - Falls back cleanly to host system `python` / `py -3.12` / `py -3`.
 * - NEVER executes any `.venv` inside a student folder, and resolves absolute `sys.executable` to avoid Windows CWD hijacking.
 */
export function resolveHostPythonForKind(kind: PythonRunKind): HostPythonResolution {
  const venvProbe = getCachedVenvProbe();
  const sysProbes = getCachedSystemPythonProbes();

  const hasWebPkg = (pkgs: Set<string>) =>
    pkgs.has("fastapi") || pkgs.has("uvicorn") || pkgs.has("flask") || pkgs.has("gradio");

  if (kind === "PYTHON_STREAMLIT") {
    if (venvProbe.executable && venvProbe.normalizedPackages.has("streamlit")) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    const sysWithStreamlit = sysProbes.find((p) => p.normalized.has("streamlit"));
    if (sysWithStreamlit) {
      return { cmd: sysWithStreamlit.exe, prefixArgs: [], source: "system" };
    }
    if (venvProbe.executable) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    if (sysProbes[0]) {
      return { cmd: sysProbes[0].exe, prefixArgs: [], source: "system" };
    }
  } else if (kind === "PYTHON_WEB") {
    if (venvProbe.executable && hasWebPkg(venvProbe.normalizedPackages)) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    const sysWithWeb = sysProbes.find((p) => hasWebPkg(p.normalized));
    if (sysWithWeb) {
      return { cmd: sysWithWeb.exe, prefixArgs: [], source: "system" };
    }
    if (venvProbe.executable) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    if (sysProbes[0]) {
      return { cmd: sysProbes[0].exe, prefixArgs: [], source: "system" };
    }
  } else if (kind === "PYTHON") {
    if (venvProbe.executable && venvProbe.normalizedPackages.has("pyqt6")) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    const sysWithPyQt = sysProbes.find(
      (p) =>
        p.normalized.has("pyqt6") ||
        p.normalized.has("pyqt5") ||
        p.normalized.has("pyside6")
    );
    if (sysWithPyQt) {
      return { cmd: sysWithPyQt.exe, prefixArgs: [], source: "system" };
    }
    if (sysProbes[0]) {
      return { cmd: sysProbes[0].exe, prefixArgs: [], source: "system" };
    }
    if (venvProbe.executable) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
  } else {
    // PYTHON_CONSOLE
    if (venvProbe.executable) {
      return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
    }
    if (sysProbes[0]) {
      return { cmd: sysProbes[0].exe, prefixArgs: [], source: "system" };
    }
  }

  throw new Error("Không tìm thấy Python trên máy tính này.");
}

/**
 * Inspects `data/streamlit-venv` and host system Python(s) to report environment readiness
 * and missing recommended Demo Day packages.
 */
export function getDemoPythonEnvironmentStatus(): DemoPythonEnvironmentStatus {
  const venvPythonPath = resolveDemoPythonVenvPath();
  const venvProbe = getCachedVenvProbe();
  const sysProbes = getCachedSystemPythonProbes();

  const installedDisplayByNorm = new Map<string, string>();
  const addPackages = (pkgs: string[]) => {
    for (const pkg of pkgs) {
      const norm = normalizePyPackageName(pkg);
      if (norm && !installedDisplayByNorm.has(norm)) {
        installedDisplayByNorm.set(norm, pkg);
      }
    }
  };

  if (venvProbe.executable) {
    addPackages(venvProbe.packages);
  }
  for (const sp of sysProbes) {
    addPackages(sp.packages);
  }

  const installedPackages = Array.from(installedDisplayByNorm.values()).sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" })
  );

  const missingRecommendedPackages = RECOMMENDED_DEMO_PYTHON_PACKAGES.filter(
    (pkg) => !installedDisplayByNorm.has(normalizePyPackageName(pkg))
  );

  return {
    venvExists: Boolean(venvProbe.executable),
    venvPythonPath,
    systemPythonPath: sysProbes[0]?.exe ?? null,
    installedPackages,
    missingRecommendedPackages,
  };
}

function extractTopLevelImportsFromSource(source: string): string[] {
  const codeOnly = stripPythonCommentsAndDocstrings(source);
  const imports = new Set<string>();
  const identRegex = /^[A-Za-z_][A-Za-z0-9_]*$/;

  for (const rawLine of codeOnly.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // `from pkg.sub import x` (skip relative imports like `from . import x` or `from ..utils import y`)
    const fromMatch = /^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\b/.exec(line);
    if (fromMatch) {
      const top = fromMatch[1].split(".")[0];
      if (identRegex.test(top)) {
        imports.add(top);
      }
      continue;
    }

    // `import a, b as c, d.e`
    const importMatch = /^import\s+(.+)$/.exec(line);
    if (importMatch) {
      const rest = importMatch[1].split(";")[0];
      for (const part of rest.split(",")) {
        const cleaned = part.trim().split(/\s+as\s+/i)[0]?.trim() || "";
        const top = cleaned.split(".")[0];
        if (identRegex.test(top)) {
          imports.add(top);
        }
      }
    }
  }

  return Array.from(imports);
}

function formatPyCompileError(stderr: string, relPath: string): string {
  const cleaned = redactSecrets(String(stderr || "").trim());
  const lineMatch = /line\s+(\d+)/i.exec(cleaned);
  const syntaxMatch = /(?:SyntaxError|IndentationError|TabError|ValueError):\s*([^\r\n]+)/i.exec(
    cleaned
  );
  if (syntaxMatch) {
    const lineInfo = lineMatch ? ` (dòng ${lineMatch[1]})` : "";
    return `${relPath}${lineInfo}: ${syntaxMatch[0].slice(0, 140)}`;
  }
  const lastLine = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return lastLine ? `${relPath}: ${lastLine.slice(0, 140)}` : `${relPath}: Lỗi cú pháp Python.`;
}

function runLightweightSyntaxCheck(
  pyFiles: Array<{ fullPath: string; relPath: string }>
): string[] {
  if (pyFiles.length === 0) return [];

  let pyExe: string | null = null;
  try {
    const venvProbe = getCachedVenvProbe();
    const sysProbes = getCachedSystemPythonProbes();
    pyExe = sysProbes[0]?.exe || venvProbe.executable || null;
  } catch {
    pyExe = null;
  }
  if (!pyExe) return [];

  const targetFiles = pyFiles.slice(0, 50);
  const tempPyCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-demo-pycache-"));

  try {
    const env = buildSafeDemoPythonEnv({
      PYTHONPYCACHEPREFIX: tempPyCacheDir,
    });
    // Batch check first (~80ms when all valid, zero mutations to student folder thanks to PYTHONPYCACHEPREFIX)
    const batchRes = spawnSync(
      pyExe,
      ["-m", "py_compile", ...targetFiles.map((f) => f.fullPath)],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        timeout: PY_COMPILE_TIMEOUT_MS,
        env,
      }
    );

    if (batchRes.status === 0) {
      return [];
    }

    // Isolate exact failing file(s) without leaking absolute host paths
    const errors: string[] = [];
    for (const file of targetFiles.slice(0, 25)) {
      const singleRes = spawnSync(pyExe, ["-m", "py_compile", file.fullPath], {
        cwd: process.cwd(),
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        timeout: 2000,
        env,
      });
      if (singleRes.status !== 0) {
        errors.push(
          formatPyCompileError(singleRes.stderr || singleRes.stdout || "", file.relPath)
        );
      }
    }
    return errors;
  } catch {
    return [];
  } finally {
    try {
      fs.rmSync(tempPyCacheDir, { recursive: true, force: true });
    } catch {
      // Ignore temp pycache cleanup failure
    }
  }
}

/**
 * Scans `.py` files inside a student's allowlisted folder (read-only, skipping `.venv`/`__pycache__`/`_spck_*`
 * and symlinks), extracts third-party imports, checks which allowlisted packages are missing on our host Python(s),
 * and runs a non-mutating syntax check via `python -m py_compile` (`PYTHONPYCACHEPREFIX` in `os.tmpdir()`).
 */
export function scanStudentPythonImports(
  studentRootDir: string
): StudentPythonImportScanResult {
  const safeRoot = assertPathAllowed(studentRootDir);
  const rootStat = fs.lstatSync(safeRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Thư mục học sinh không hợp lệ hoặc là symlink.");
  }
  const realRoot = fs.realpathSync(safeRoot);
  const normRoot = normalizePathKey(realRoot);
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;

  const pyFiles: Array<{ fullPath: string; relPath: string }> = [];
  const localModules = new Set<string>();
  const localModulesLower = new Set<string>();

  const walk = (currentDir: string, depth: number) => {
    if (depth > 4 || pyFiles.length >= MAX_SCAN_PY_FILES) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (pyFiles.length >= MAX_SCAN_PY_FILES) break;
      const name = entry.name;
      const lower = name.toLowerCase();
      if (
        !name ||
        name.startsWith(".") ||
        lower.startsWith("_spck_") ||
        lower.startsWith("_portal_") ||
        SKIP_PYTHON_SCAN_DIRS.has(lower)
      ) {
        continue;
      }

      const fullPath = path.join(currentDir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;

      let realEntry: string;
      try {
        realEntry = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!normalizePathKey(realEntry).startsWith(rootPrefix)) continue;

      if (st.isDirectory()) {
        localModules.add(name);
        localModulesLower.add(lower);
        walk(realEntry, depth + 1);
      } else if (st.isFile() && lower.endsWith(".py")) {
        if (isSensitiveSecretFile(lower)) continue;
        const stem = path.parse(name).name;
        localModules.add(stem);
        localModulesLower.add(stem.toLowerCase());
        if (st.size <= MAX_SCAN_SINGLE_PY_BYTES) {
          pyFiles.push({
            fullPath: realEntry,
            relPath: path.relative(realRoot, realEntry).replace(/\\/g, "/"),
          });
        }
      }
    }
  };

  walk(realRoot, 0);

  const stdlibModules = getPythonStdlibModules();
  const thirdPartyImports = new Set<string>();

  for (const file of pyFiles) {
    let source = "";
    try {
      source = fs.readFileSync(file.fullPath, "utf8");
    } catch {
      continue;
    }
    for (const mod of extractTopLevelImportsFromSource(source)) {
      if (stdlibModules.has(mod) || stdlibModules.has(mod.toLowerCase())) continue;
      if (localModules.has(mod) || localModulesLower.has(mod.toLowerCase())) continue;
      thirdPartyImports.add(mod);
    }
  }

  const requiredImports = Array.from(thirdPartyImports).sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" })
  );

  const envStatus = getDemoPythonEnvironmentStatus();
  const installedNormSet = new Set(envStatus.installedPackages.map(normalizePyPackageName));

  const missingSet = new Set<string>();
  const unrecognizedSet = new Set<string>();

  for (const imp of requiredImports) {
    const key = imp.toLowerCase();
    const mappedPkg =
      ALLOWED_DEMO_PYTHON_PACKAGES[key] ||
      ALLOWED_DEMO_PYTHON_PACKAGES[key.replace(/_/g, "-")];
    if (mappedPkg) {
      if (!installedNormSet.has(normalizePyPackageName(mappedPkg))) {
        missingSet.add(mappedPkg);
      }
    } else {
      unrecognizedSet.add(imp);
    }
  }

  const syntaxErrors = runLightweightSyntaxCheck(pyFiles);

  return {
    pyFilesCount: pyFiles.length,
    requiredImports,
    missingAllowlistedPackages: Array.from(missingSet).sort((a, b) =>
      a.localeCompare(b, "en", { sensitivity: "base" })
    ),
    unrecognizedImports: Array.from(unrecognizedSet).sort((a, b) =>
      a.localeCompare(b, "en", { sensitivity: "base" })
    ),
    syntaxErrors,
  };
}

export function formatPythonCrashMessage(stderrText: string, fileName: string): string {
  const safeText = redactSecrets(String(stderrText || ""));
  const modMatch = safeText.match(
    /ModuleNotFoundError:\s*No module named\s*['"]([^'"]+)['"]/i
  );
  if (modMatch) {
    return `Thiếu thư viện '${modMatch[1]}' trên máy thầy khi chạy ${fileName}.`;
  }
  const importMatch = safeText.match(/ImportError:\s*([^\r\n]+)/i);
  if (importMatch) {
    return `Lỗi import thư viện trong ${fileName}: ${importMatch[1].slice(0, 120)}`;
  }
  const syntaxMatch = safeText.match(/(?:SyntaxError|IndentationError):\s*([^\r\n]+)/i);
  if (syntaxMatch) {
    return `Lỗi cú pháp trong ${fileName}: ${syntaxMatch[1].slice(0, 120)}`;
  }
  const lastLine = safeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return lastLine
    ? `Không chạy được ${fileName}: ${lastLine.slice(0, 140)}`
    : `Tệp ${fileName} bị thoát lỗi ngay khi mở.`;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr !== "string" && addr.port > 0) {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("Không cấp phát được cổng nội bộ 127.0.0.1.")));
      }
    });
  });
}

function killChildTreeSync(pid: number | undefined, child?: ChildProcess): void {
  if (pid && pid > 0) {
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
          shell: false,
        });
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Process already exited
    }
  }
  try {
    child?.kill("SIGKILL");
  } catch {
    // Ignore
  }
}

function detachRunningChildPipes(child: ChildProcess): void {
  child.stdout?.removeAllListeners("data");
  child.stderr?.removeAllListeners("data");
  child.stdout?.resume();
  child.stderr?.resume();
  (child.stdout as unknown as { unref?: () => void })?.unref?.();
  (child.stderr as unknown as { unref?: () => void })?.unref?.();
  child.unref();
}

function detectPortFromServerOutput(output: string): number | null {
  const regex =
    /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{2,5})/gi;
  let lastPort: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const p = Number(match[1]);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) {
      lastPort = p;
    }
  }
  return lastPort;
}

async function probeLoopbackHttp(url: string, timeoutMs = 1200): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "manual" });
    return res.status;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function resolveGuiPythonForFile(safeFile: string): HostPythonResolution {
  const sample = readFileHeadUtf8(safeFile, PYTHON_CLASSIFY_READ_BYTES);
  const imports = extractTopLevelImportsFromSource(sample).map((i) => i.toLowerCase());
  const needsQt = imports.some((i) => i === "pyqt6" || i === "pyqt5" || i === "pyside6");
  if (needsQt) {
    return resolveHostPythonForKind("PYTHON");
  }

  // For non-Qt GUI apps (e.g. pygame, customtkinter, tkinter + matplotlib/pillow),
  // if demo_venv has imported packages that the default system Python lacks, prefer demo_venv.
  const venvProbe = getCachedVenvProbe();
  const sysProbes = getCachedSystemPythonProbes();
  if (venvProbe.executable && imports.length > 0) {
    const mappedNorms = imports
      .map((imp) => ALLOWED_DEMO_PYTHON_PACKAGES[imp])
      .filter((pkg): pkg is string => Boolean(pkg))
      .map(normalizePyPackageName);
    if (mappedNorms.length > 0) {
      const venvScore = mappedNorms.filter((n) => venvProbe.normalizedPackages.has(n)).length;
      const sysScore = sysProbes[0]
        ? mappedNorms.filter((n) => sysProbes[0].normalized.has(n)).length
        : 0;
      if (venvScore > sysScore) {
        return { cmd: venvProbe.executable, prefixArgs: [], source: "demo_venv" };
      }
    }
  }

  return resolveHostPythonForKind("PYTHON");
}

async function launchStreamlitMode(
  params: LaunchPythonSmartParams,
  fileName: string
): Promise<PythonSmartLaunchResult> {
  const py = resolveHostPythonForKind("PYTHON_STREAMLIT");
  const port = await allocateLoopbackPort();
  const healthUrl = `http://127.0.0.1:${port}/_stcore/health`;
  const openUrl = `http://127.0.0.1:${port}`;

  const child = spawn(
    py.cmd,
    [
      ...py.prefixArgs,
      "-m",
      "streamlit",
      "run",
      params.safeFile,
      "--server.port",
      String(port),
      "--server.address",
      "127.0.0.1",
      "--server.headless",
      "true",
      "--browser.gatherUsageStats",
      "false",
    ],
    {
      cwd: path.dirname(params.safeFile),
      env: buildSafeDemoPythonEnv({
        STREAMLIT_SERVER_HEADLESS: "true",
        STREAMLIT_SERVER_ADDRESS: "127.0.0.1",
        STREAMLIT_SERVER_FILE_WATCHER_TYPE: "none",
        STREAMLIT_SERVER_RUN_ON_SAVE: "false",
        STREAMLIT_BROWSER_GATHER_USAGE_STATS: "false",
        STREAMLIT_GLOBAL_DEVELOPMENT_MODE: "false",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    }
  );

  let stderrBuf = "";
  let stdoutBuf = "";
  let spawnErr: Error | null = null;
  let exitedCode: number | null = null;
  let hasExited = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdoutBuf.length < 16_384) stdoutBuf += chunk.toString("utf8");
  });
  child.once("error", (err) => {
    spawnErr = err;
  });
  child.once("exit", (code) => {
    hasExited = true;
    exitedCode = code;
    if (child.pid) {
      params.unregisterProcess(child.pid);
    }
  });

  const deadline = Date.now() + STREAMLIT_HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnErr) {
      return {
        ok: false,
        kind: "PYTHON_STREAMLIT",
        error: `Không khởi chạy được Streamlit cho ${fileName}: ${(spawnErr as Error).message}`,
        activeProcessCount: params.getActiveCount(),
      };
    }
    if (hasExited) {
      const combined = stderrBuf.trim() ? stderrBuf : stdoutBuf;
      return {
        ok: false,
        kind: "PYTHON_STREAMLIT",
        error: formatPythonCrashMessage(combined, fileName),
        activeProcessCount: params.getActiveCount(),
      };
    }

    const status = await probeLoopbackHttp(healthUrl, 1200);
    if (status !== null && status >= 200 && status < 400) {
      if (child.pid) {
        params.registerProcess(child.pid, fileName);
      }
      detachRunningChildPipes(child);
      return {
        ok: true,
        kind: "PYTHON_STREAMLIT",
        openUrl,
        pid: child.pid,
        message: `✓ Đã bật Streamlit (${fileName})`,
        activeProcessCount: params.getActiveCount(),
      };
    }

    await sleep(250);
  }

  killChildTreeSync(child.pid, child);
  const combined = stderrBuf.trim() ? stderrBuf : stdoutBuf;
  return {
    ok: false,
    kind: "PYTHON_STREAMLIT",
    error: combined.trim()
      ? formatPythonCrashMessage(combined, fileName)
      : `Streamlit không phản hồi sau ${Math.round(STREAMLIT_HEALTH_TIMEOUT_MS / 1000)}s khi chạy ${fileName} (exit=${exitedCode ?? "timeout"}).`,
    activeProcessCount: params.getActiveCount(),
  };
}

async function launchPythonWebMode(
  params: LaunchPythonSmartParams,
  fileName: string
): Promise<PythonSmartLaunchResult> {
  const py = resolveHostPythonForKind("PYTHON_WEB");
  const port = await allocateLoopbackPort();
  const sample = readFileHeadUtf8(params.safeFile, PYTHON_CLASSIFY_READ_BYTES);
  const codeOnly = stripPythonCommentsAndDocstrings(sample);

  const fastApiMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:fastapi\.)?FastAPI\s*\(/m.exec(
    codeOnly
  );
  const hasMainUvicorn =
    /if\s+__name__\s*==\s*['"]__main__['"][\s\S]*uvicorn\.run\s*\(/.test(codeOnly);
  const hasFlask = /\bFlask\s*\(/.test(codeOnly);
  const hasMainRun =
    /if\s+__name__\s*==\s*['"]__main__['"][\s\S]*\.run\s*\(/.test(codeOnly);

  const stem = path.parse(params.safeFile).name;
  const isValidPyModuleStem = /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem);

  let spawnArgs: string[];
  const extraEnv: Record<string, string> = {
    HOST: "127.0.0.1",
    PORT: String(port),
    UVICORN_HOST: "127.0.0.1",
    UVICORN_PORT: String(port),
    FLASK_RUN_HOST: "127.0.0.1",
    FLASK_RUN_PORT: String(port),
    GRADIO_SERVER_NAME: "127.0.0.1",
    GRADIO_SERVER_PORT: String(port),
  };

  if (fastApiMatch && !hasMainUvicorn) {
    const appVar = fastApiMatch[1] || "app";
    if (isValidPyModuleStem) {
      spawnArgs = [
        ...py.prefixArgs,
        "-m",
        "uvicorn",
        `${stem}:${appVar}`,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
      ];
    } else {
      extraEnv.MINDX_WEB_FILE = params.safeFile;
      extraEnv.MINDX_WEB_APP_VAR = appVar;
      spawnArgs = [
        ...py.prefixArgs,
        "-c",
        "import importlib.util, os, uvicorn; " +
          "spec = importlib.util.spec_from_file_location('mindx_web_mod', os.environ['MINDX_WEB_FILE']); " +
          "mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); " +
          "uvicorn.run(getattr(mod, os.environ['MINDX_WEB_APP_VAR']), host='127.0.0.1', port=int(os.environ['PORT']))",
      ];
    }
  } else if (hasFlask && !hasMainRun) {
    spawnArgs = [
      ...py.prefixArgs,
      "-m",
      "flask",
      "--app",
      params.safeFile,
      "run",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--no-reload",
    ];
  } else {
    spawnArgs = [...py.prefixArgs, params.safeFile];
  }

  const child = spawn(py.cmd, spawnArgs, {
    cwd: path.dirname(params.safeFile),
    env: buildSafeDemoPythonEnv(extraEnv),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });

  let stderrBuf = "";
  let stdoutBuf = "";
  let spawnErr: Error | null = null;
  let hasExited = false;

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    if (stdoutBuf.length < 16_384) stdoutBuf += chunk.toString("utf8");
  });
  child.once("error", (err) => {
    spawnErr = err;
  });
  child.once("exit", () => {
    hasExited = true;
    if (child.pid) {
      params.unregisterProcess(child.pid);
    }
  });

  const deadline = Date.now() + WEB_HEALTH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnErr) {
      return {
        ok: false,
        kind: "PYTHON_WEB",
        error: `Không khởi chạy được Web Python cho ${fileName}: ${(spawnErr as Error).message}`,
        activeProcessCount: params.getActiveCount(),
      };
    }
    if (hasExited) {
      const combined = stderrBuf.trim() ? stderrBuf : stdoutBuf;
      return {
        ok: false,
        kind: "PYTHON_WEB",
        error: formatPythonCrashMessage(combined, fileName),
        activeProcessCount: params.getActiveCount(),
      };
    }

    const detectedPort = detectPortFromServerOutput(`${stdoutBuf}\n${stderrBuf}`);
    const portsToProbe =
      detectedPort && detectedPort !== port ? [port, detectedPort] : [port];

    for (const candidatePort of portsToProbe) {
      const candidateUrl = `http://127.0.0.1:${candidatePort}`;
      const status = await probeLoopbackHttp(candidateUrl, 1000);
      if (status !== null && status < 500) {
        if (child.pid) {
          params.registerProcess(child.pid, fileName);
        }
        detachRunningChildPipes(child);
        return {
          ok: true,
          kind: "PYTHON_WEB",
          openUrl: candidateUrl,
          pid: child.pid,
          message: `✓ Đã bật Web Python (${fileName})`,
          activeProcessCount: params.getActiveCount(),
        };
      }
    }

    await sleep(250);
  }

  killChildTreeSync(child.pid, child);
  const combined = stderrBuf.trim() ? stderrBuf : stdoutBuf;
  return {
    ok: false,
    kind: "PYTHON_WEB",
    error: combined.trim()
      ? formatPythonCrashMessage(combined, fileName)
      : `Web Python không phản hồi sau ${Math.round(WEB_HEALTH_TIMEOUT_MS / 1000)}s khi chạy ${fileName}.`,
    activeProcessCount: params.getActiveCount(),
  };
}

function launchPythonConsoleMode(
  params: LaunchPythonSmartParams,
  fileName: string
): PythonSmartLaunchResult {
  const py = resolveHostPythonForKind("PYTHON_CONSOLE");
  const safeCwd = path.dirname(params.safeFile);

  // Defense-in-depth against control chars/quotes in env-passed paths
  for (const val of [py.cmd, params.safeFile, safeCwd]) {
    if (/[\r\n\0"]/.test(val)) {
      return {
        ok: false,
        kind: "PYTHON_CONSOLE",
        error: `Đường dẫn tệp '${fileName}' chứa ký tự không hợp lệ cho cửa sổ Terminal.`,
        activeProcessCount: params.getActiveCount(),
      };
    }
  }

  const consoleRunnerDir = path.join(os.tmpdir(), "mindx-demo-console");
  fs.mkdirSync(consoleRunnerDir, { recursive: true });

  if (process.platform === "win32") {
    const runnerBatPath = path.join(consoleRunnerDir, "run-python-console.cmd");
    // Static script: reads ONLY environment variables (ZERO interpolation of untrusted paths!)
    const batContent = [
      "@echo off",
      "setlocal disabledelayedexpansion",
      "chcp 65001 >nul",
      'cd /d "%MINDX_PY_CWD%"',
      '"%MINDX_PY_EXE%" "%MINDX_PY_FILE%"',
      "echo.",
      "echo ============================================================",
      "echo Chuong trinh da ket thuc. Nhan phim bat ky de dong cua so...",
      "echo ============================================================",
      "pause >nul",
      "",
    ].join("\r\n");

    fs.writeFileSync(runnerBatPath, batContent, "utf8");

    const env = buildSafeDemoPythonEnv({
      MINDX_PY_EXE: py.cmd,
      MINDX_PY_FILE: params.safeFile,
      MINDX_PY_CWD: safeCwd,
      MINDX_RUNNER_BAT: runnerBatPath,
    });

    const launchRes = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "$p = Start-Process -FilePath $env:MINDX_RUNNER_BAT -WorkingDirectory $env:MINDX_PY_CWD -PassThru; Write-Output $p.Id",
      ],
      {
        cwd: consoleRunnerDir,
        env,
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        timeout: 8000,
      }
    );

    if (launchRes.status !== 0) {
      const detail = redactSecrets(String(launchRes.stderr || launchRes.stdout || "").trim()).slice(
        0,
        140
      );
      return {
        ok: false,
        kind: "PYTHON_CONSOLE",
        error: `Không mở được cửa sổ Terminal cho ${fileName}${detail ? `: ${detail}` : "."}`,
        activeProcessCount: params.getActiveCount(),
      };
    }

    const parsedPid = Number(String(launchRes.stdout || "").trim().split(/\r?\n/).pop());
    const pid = Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : undefined;
    if (pid) {
      params.registerProcess(pid, fileName);
    }

    return {
      ok: true,
      kind: "PYTHON_CONSOLE",
      pid,
      message: `✓ Đã mở Terminal chạy ${fileName}`,
      activeProcessCount: params.getActiveCount(),
    };
  }

  // Non-Windows fallback (safe direct spawn, shell: false)
  const runnerShPath = path.join(consoleRunnerDir, "run-python-console.sh");
  const shContent = [
    "#!/usr/bin/env sh",
    'cd "$MINDX_PY_CWD" || exit 1',
    'exec "$MINDX_PY_EXE" "$MINDX_PY_FILE"',
    "",
  ].join("\n");
  fs.writeFileSync(runnerShPath, shContent, { encoding: "utf8", mode: 0o700 });

  const child = spawn("sh", [runnerShPath], {
    cwd: safeCwd,
    env: buildSafeDemoPythonEnv({
      MINDX_PY_EXE: py.cmd,
      MINDX_PY_FILE: params.safeFile,
      MINDX_PY_CWD: safeCwd,
    }),
    detached: true,
    stdio: "ignore",
    shell: false,
  });
  if (child.pid) {
    params.registerProcess(child.pid, fileName);
  }
  child.unref();

  return {
    ok: true,
    kind: "PYTHON_CONSOLE",
    pid: child.pid,
    message: `✓ Đã mở Terminal chạy ${fileName}`,
    activeProcessCount: params.getActiveCount(),
  };
}

async function launchPythonGuiMode(
  params: LaunchPythonSmartParams,
  fileName: string
): Promise<PythonSmartLaunchResult> {
  const py = resolveGuiPythonForFile(params.safeFile);

  return new Promise<PythonSmartLaunchResult>((resolve) => {
    const child = spawn(py.cmd, [...py.prefixArgs, params.safeFile], {
      cwd: path.dirname(params.safeFile),
      env: buildSafeDemoPythonEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: false,
      shell: false,
    });

    let stderrBuf = "";
    let settled = false;

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 8192) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: false,
        kind: "PYTHON",
        error: `Không khởi chạy được Python cho ${fileName}: ${err.message}`,
        activeProcessCount: params.getActiveCount(),
      });
    });

    child.once("exit", (code) => {
      if (child.pid) {
        params.unregisterProcess(child.pid);
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve({
          ok: true,
          kind: "PYTHON",
          pid: child.pid,
          message: `✓ Đã chạy xong ${fileName}`,
          activeProcessCount: params.getActiveCount(),
        });
      } else {
        resolve({
          ok: false,
          kind: "PYTHON",
          error: formatPythonCrashMessage(stderrBuf, fileName),
          activeProcessCount: params.getActiveCount(),
        });
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (child.pid) {
        params.registerProcess(child.pid, fileName);
      }
      detachRunningChildPipes(child);
      resolve({
        ok: true,
        kind: "PYTHON",
        pid: child.pid,
        message: `✓ Đang chạy ${fileName}`,
        activeProcessCount: params.getActiveCount(),
      });
    }, PYTHON_CRASH_WAIT_MS);
  });
}

function resolveVerifiedZipStagedPythonFile(resolvedTarget: string): string | null {
  const zipStageRoot = path.resolve(os.tmpdir(), "mindx-demo-zip-stage");
  if (!fs.existsSync(zipStageRoot)) return null;

  let stageRootStat: fs.Stats;
  try {
    stageRootStat = fs.lstatSync(zipStageRoot);
  } catch {
    return null;
  }
  if (stageRootStat.isSymbolicLink() || !stageRootStat.isDirectory()) {
    return null;
  }

  let realStageRoot: string;
  try {
    realStageRoot = fs.realpathSync(zipStageRoot);
  } catch {
    return null;
  }

  const normTarget = normalizePathKey(resolvedTarget);
  const rawRootPrefix = normalizePathKey(zipStageRoot).endsWith(path.sep)
    ? normalizePathKey(zipStageRoot)
    : normalizePathKey(zipStageRoot) + path.sep;
  const realRootPrefix = normalizePathKey(realStageRoot).endsWith(path.sep)
    ? normalizePathKey(realStageRoot)
    : normalizePathKey(realStageRoot) + path.sep;

  let matchedBase: string | null = null;
  if (normTarget.startsWith(realRootPrefix)) {
    matchedBase = realStageRoot;
  } else if (normTarget.startsWith(rawRootPrefix)) {
    matchedBase = zipStageRoot;
  }
  if (!matchedBase) return null;

  const rel = path.relative(matchedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }

  const segs = rel.split(path.sep).filter(Boolean);
  // Staged zip files always reside inside `<cacheKey>/<file.py>` (at least 2 segments below root)
  if (segs.length < 2) return null;

  let cursor = matchedBase;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (!seg || seg === "." || seg === ".." || seg.includes("\0") || isSensitiveSecretFile(seg)) {
      return null;
    }
    cursor = path.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
    if (i < segs.length - 1 && !st.isDirectory()) return null;
    if (i === segs.length - 1 && !st.isFile()) return null;
  }

  let realTarget: string;
  let finalStat: fs.Stats;
  try {
    finalStat = fs.lstatSync(cursor);
    realTarget = fs.realpathSync(cursor);
  } catch {
    return null;
  }

  if (finalStat.isSymbolicLink() || !finalStat.isFile()) return null;
  if (!normalizePathKey(realTarget).startsWith(realRootPrefix)) return null;
  if (path.extname(realTarget).toLowerCase() !== ".py") return null;

  const sampleBuf = finalStat.size <= 64 * 1024 ? fs.readFileSync(realTarget) : undefined;
  if (isSensitiveSecretFile(path.basename(realTarget), sampleBuf)) {
    return null;
  }

  return realTarget;
}

function resolveVerifiedLaunchablePythonFile(rawFilePath: string): string {
  const trimmed = String(rawFilePath || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Đường dẫn tệp Python không hợp lệ.");
  }

  const resolvedTarget = path.resolve(trimmed);

  // Zone 1: Standard allowlisted student folder
  if (isPathAllowed(resolvedTarget)) {
    const safePath = assertPathAllowed(resolvedTarget);
    if (!isRegularNonSymlinkFile(safePath)) {
      throw new Error("Tệp Python không hợp lệ hoặc là symlink.");
    }
    const realTarget = assertPathAllowed(fs.realpathSync(safePath));
    if (path.extname(realTarget).toLowerCase() !== ".py") {
      throw new Error("Chỉ hỗ trợ chạy tệp Python (.py).");
    }
    const st = fs.lstatSync(realTarget);
    const sampleBuf = st.size <= 64 * 1024 ? fs.readFileSync(realTarget) : undefined;
    if (isSensitiveSecretFile(path.basename(realTarget), sampleBuf)) {
      throw new Error("Tệp bị chặn vì chứa thông tin nhạy cảm.");
    }
    return realTarget;
  }

  // Zone 2: Verified non-symlink .py inside os.tmpdir()/mindx-demo-zip-stage/
  const stagedSafe = resolveVerifiedZipStagedPythonFile(resolvedTarget);
  if (stagedSafe) {
    return stagedSafe;
  }

  // Trigger standard allowlist security exception when outside both trusted zones
  assertPathAllowed(resolvedTarget);
  throw new Error("Tệp Python không hợp lệ hoặc nằm ngoài thư mục cho phép.");
}

/**
 * Multi-mode Python launcher for Demo Day (`PYTHON_STREAMLIT`, `PYTHON_WEB`,
 * `PYTHON_CONSOLE`, and desktop GUI `PYTHON`).
 * Accepts `.py` files either inside `assertPathAllowed` student folders OR
 * strictly contained (zero symlinks) inside `os.tmpdir()/mindx-demo-zip-stage/`.
 */
export async function launchPythonSmart(
  params: LaunchPythonSmartParams
): Promise<PythonSmartLaunchResult> {
  const safeRealPath = resolveVerifiedLaunchablePythonFile(params.safeFile);
  const fileName = path.basename(safeRealPath);

  if (params.dryRun && !params.allowPythonInDryRun) {
    return {
      ok: true,
      kind: params.kind,
      dryRun: true,
      message: `✓ Đã bật ${fileName}`,
      activeProcessCount: params.getActiveCount(),
    };
  }

  params.stopPrevious();

  const normalizedParams: LaunchPythonSmartParams = {
    ...params,
    safeFile: safeRealPath,
  };

  if (params.kind === "PYTHON_STREAMLIT") {
    return launchStreamlitMode(normalizedParams, fileName);
  }
  if (params.kind === "PYTHON_WEB") {
    return launchPythonWebMode(normalizedParams, fileName);
  }
  if (params.kind === "PYTHON_CONSOLE") {
    return launchPythonConsoleMode(normalizedParams, fileName);
  }
  return launchPythonGuiMode(normalizedParams, fileName);
}

async function runSpawnAsync(
  cmd: string,
  args: string[],
  timeoutMs: number
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  if (isEmergencyStopped()) {
    throw new Error("Đã dừng cài đặt thư viện Python theo lệnh Dừng khẩn cấp (Stop Bot).");
  }

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: process.cwd(),
      env: buildSafeDemoPythonEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      clearInterval(abortInterval);
      clearTimeout(timeoutTimer);
    };

    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
      if (stdout.length > 65_536) stdout = stdout.slice(-65_536);
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
      if (stderr.length > 65_536) stderr = stderr.slice(-65_536);
    });

    const abortInterval = setInterval(() => {
      if (isEmergencyStopped() && !settled) {
        settled = true;
        cleanup();
        killChildTreeSync(child.pid, child);
        reject(new Error("Đã dừng cài đặt thư viện Python theo lệnh Dừng khẩn cấp (Stop Bot)."));
      }
    }, 500);
    abortInterval.unref?.();

    const timeoutTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        killChildTreeSync(child.pid, child);
        reject(new Error(`Quá thời gian thực thi lệnh Python (${Math.round(timeoutMs / 1000)}s).`));
      }
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (err) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });
    child.once("close", (code) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ exitCode: code, stdout, stderr });
      }
    });
  });
}

function resolveVenvBuilderPython(): { cmd: string; prefixArgs: string[] } | null {
  const candidates: Array<{ cmd: string; prefixArgs: string[] }> =
    process.platform === "win32"
      ? [
          { cmd: "py", prefixArgs: ["-3.12"] },
          { cmd: "python", prefixArgs: [] },
          { cmd: "py", prefixArgs: ["-3"] },
        ]
      : [
          { cmd: "python3", prefixArgs: [] },
          { cmd: "python", prefixArgs: [] },
        ];

  for (const cand of candidates) {
    const probed = probePythonInterpreterSync(cand.cmd, cand.prefixArgs);
    if (probed) {
      return { cmd: probed.executable, prefixArgs: [] };
    }
  }
  return null;
}

/**
 * Installs ONLY strictly allowlisted MindX Demo Day Python packages into `data/streamlit-venv`
 * (or `MINDX_DEMO_PYTHON_VENV_DIR` in tests), rejecting any unknown or flag-like entries
 * in `rejected[]` and creating the venv automatically if absent.
 */
export async function installAllowedDemoPythonPackages(
  packages: string[]
): Promise<InstallDemoPythonPackagesResult> {
  const venvDir = resolveVenvDir();
  const venvPythonPath = resolveDemoPythonVenvPath();

  const safePackages: string[] = [];
  const safeSet = new Set<string>();
  const rejected: string[] = [];
  const rejectedSet = new Set<string>();

  for (const rawItem of packages || []) {
    const raw = String(rawItem || "").trim();
    if (!raw) continue;

    // Strictly reject flags, URLs, paths, specifiers, or shell characters
    if (
      raw.startsWith("-") ||
      /[\s/\\:@=<>;|&`"'\0]/.test(raw)
    ) {
      if (!rejectedSet.has(raw)) {
        rejectedSet.add(raw);
        rejected.push(raw);
      }
      continue;
    }

    const lower = raw.toLowerCase();
    const mapped =
      ALLOWED_DEMO_PYTHON_PACKAGES[lower] ||
      ALLOWED_DEMO_PYTHON_PACKAGES[lower.replace(/_/g, "-")];

    if (mapped) {
      if (!safeSet.has(mapped)) {
        safeSet.add(mapped);
        safePackages.push(mapped);
      }
    } else if (!rejectedSet.has(raw)) {
      rejectedSet.add(raw);
      rejected.push(raw);
    }
  }

  if (safePackages.length === 0) {
    return {
      ok: rejected.length === 0,
      installed: [],
      rejected,
      createdVenv: false,
      venvPythonPath,
      message:
        rejected.length > 0
          ? `Đã chặn ${rejected.length} gói không nằm trong danh sách cho phép.`
          : "Không có thư viện nào cần cài đặt.",
      ...(rejected.length > 0
        ? { error: `Các gói bị từ chối vì không nằm trong allowlist: ${rejected.join(", ")}` }
        : {}),
    };
  }

  let createdVenv = false;
  if (!isRegularNonSymlinkFile(venvPythonPath)) {
    const builder = resolveVenvBuilderPython();
    if (!builder) {
      return {
        ok: false,
        installed: [],
        rejected,
        createdVenv: false,
        venvPythonPath,
        error: "Không tìm thấy Python trên máy để khởi tạo môi trường ảo Demo Day.",
      };
    }

    fs.mkdirSync(path.dirname(venvDir), { recursive: true });
    const venvRes = await runSpawnAsync(
      builder.cmd,
      [...builder.prefixArgs, "-m", "venv", venvDir],
      VENV_CREATE_TIMEOUT_MS
    );

    if (venvRes.exitCode !== 0 || !isRegularNonSymlinkFile(venvPythonPath)) {
      const tail = redactSecrets(`${venvRes.stderr}\n${venvRes.stdout}`.trim().slice(-300));
      return {
        ok: false,
        installed: [],
        rejected,
        createdVenv: false,
        venvPythonPath,
        error: `Không tạo được môi trường ảo Python Demo Day${tail ? `: ${tail}` : "."}`,
        outputTail: tail,
      };
    }
    createdVenv = true;
  }

  const pipRes = await runSpawnAsync(
    venvPythonPath,
    ["-m", "pip", "install", "--disable-pip-version-check", ...safePackages],
    PIP_INSTALL_TIMEOUT_MS
  );

  resetDemoPythonCacheForTests();

  const outputTail = redactSecrets(`${pipRes.stdout}\n${pipRes.stderr}`.trim().slice(-600));
  if (pipRes.exitCode !== 0) {
    return {
      ok: false,
      installed: [],
      rejected,
      createdVenv,
      venvPythonPath,
      error: `Cài đặt thư viện thất bại (mã thoát ${pipRes.exitCode ?? "?"}): ${outputTail.slice(-240)}`,
      outputTail,
    };
  }

  return {
    ok: true,
    installed: safePackages,
    rejected,
    createdVenv,
    venvPythonPath,
    message: `✓ Đã cài đặt ${safePackages.length} thư viện (${safePackages.join(", ")})`,
    outputTail,
  };
}
