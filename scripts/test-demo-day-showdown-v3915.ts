/**
 * KIỂM THỬ TOÀN DIỆN v3.9.15 — TRANG THI & DEMO CUỐI KHÓA SHOWDOWN (/demo-day)
 *
 * Bao phủ 4 nhóm kiểm thử cô lập hoàn toàn trong `os.tmpdir()` (0 ghi vào `data/` thật):
 * - [SD-01] GameMaker 2 tầng (GX.games chính + `Chạy từ máy` Offline WASM COOP/COEP, cache reuse,
 *           bảo toàn 100% SHA-256 tệp `.yyz` gốc của học sinh)
 * - [SD-02] Python 4 chế độ (`PYTHON`, `PYTHON_CONSOLE`, `PYTHON_STREAMLIT`, `PYTHON_WEB`),
 *           quét import & lỗi cú pháp không tạo `__pycache__`, khóa chặt `ALLOWED_DEMO_PYTHON_PACKAGES`,
 *           và `POST /api/demo-day/preflight` (403 Local-Only, 400 JSON lỗi, `CHECK_CLASS`)
 * - [SD-03] Bảo mật giải nén `.zip` (chặn Zip Slip `../`, bỏ qua `.env`/`__MACOSX`, tái sử dụng cache),
 *           bộ đọc Slide `.pptx` trên trình duyệt (title/bullets/ảnh PNG base64), chuẩn hóa Google Slides
 *           `/edit` -> `/present`, tiêu đề PDF `inline` & CORS hẹp `.sb3` (`https://turbowarp.org`),
 *           và thư viện ảnh Robotics (`ROBOTICS_GALLERY`)
 * - [SD-04] E2E trình duyệt Chromium thật trên Next.js `127.0.0.1:3097 --webpack` (Light & Dark,
 *           `1280×800`, `1366×768`, `1440×900`): Vòng xoay `🎡 Vòng xoay` lưu thứ tự vào SQLite,
 *           sân khấu GameMaker GX.games + `💻 Chạy từ máy` (0 rò rỉ đường dẫn/đuôi tệp), đồng hồ
 *           `dd-stage-turn-badge` (timer removed), modal `DemoPptxViewerModal`, modal `DemoRoboticsGalleryModal`,
 *           Pre-flight Prep `dd-preflight-check-btn`, WCAG AA >= 4.5:1 Sáng/Tối, 0px tràn ngang,
 *           TopNavbar 1 dòng <= 60px, và 0 lỗi console/page.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import { chromium, type Page } from "playwright";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const MINIMAL_VALID_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
  "utf8"
);

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function waitForHttpReady(url: string, timeoutMs = 90_000): Promise<void> {
  const start = Date.now();
  let lastErr = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err: unknown) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(400);
  }
  throw new Error(`Hết thời gian chờ máy chủ kiểm thử tại ${url}: ${lastErr}`);
}

function killProcessTree(proc: ChildProcess | null) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
    } else {
      proc.kill("SIGKILL");
    }
  } catch {
    // Ignore already terminated process
  }
}

/**
 * Builds a raw ZIP buffer with exact entry names (including traversal entries like `../escape.txt`)
 * so Zip Slip rejection is verified without `adm-zip` sanitizing entry names on write.
 */
function buildRawZipArchive(
  entries: Array<{
    name: string;
    data: Buffer;
  }>
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const compressed = zlib.deflateRawSync(item.data);
    const method = 8;
    const compSize = compressed.length >>> 0;
    const uncompSize = item.data.length >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(compSize, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localChunks.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compSize, 20);
    cdh.writeUInt32LE(uncompSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset >>> 0, 42);
    centralChunks.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

/**
 * Builds a real minimal valid `.pptx` OpenXML package with 2 slides, XML entities,
 * and an embedded 1x1 PNG referenced via `ppt/slides/_rels/slide1.xml.rels`.
 */
function writeMinimalValidPptx(destPath: string): void {
  const zip = new AdmZip();

  zip.addFile(
    "[Content_Types].xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Default Extension="png" ContentType="image/png"/>` +
        `</Types>`,
      "utf8"
    )
  );

  zip.addFile(
    "ppt/slides/slide1.xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
        `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<p:cSld><p:spTree>` +
        `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody>` +
        `<a:p><a:r><a:t>Giới Thiệu Game Không Gian</a:t></a:r></a:p>` +
        `</p:txBody></p:sp>` +
        `<p:sp><p:txBody>` +
        `<a:p><a:r><a:t>Lối chơi bắn tàu 2D mượt mà</a:t></a:r></a:p>` +
        `<a:p><a:r><a:t>Âm thanh &amp; bảng điểm thời gian thực</a:t></a:r></a:p>` +
        `</p:txBody></p:sp>` +
        `<p:pic><p:blipFill><a:blip r:embed="rId1"/></p:blipFill></p:pic>` +
        `</p:spTree></p:cSld></p:sld>`,
      "utf8"
    )
  );

  zip.addFile(
    "ppt/slides/_rels/slide1.xml.rels",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/>` +
        `</Relationships>`,
      "utf8"
    )
  );

  zip.addFile("ppt/media/image1.png", VALID_1X1_PNG);

  zip.addFile(
    "ppt/slides/slide2.xml",
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ` +
        `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
        `<p:cSld><p:spTree>` +
        `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody>` +
        `<a:p><a:r><a:t>Hướng Phát Triển Tiếp Theo</a:t></a:r></a:p>` +
        `</p:txBody></p:sp>` +
        `<p:sp><p:txBody>` +
        `<a:p><a:r><a:t>Thêm chế độ co-op 2 người chơi</a:t></a:r></a:p>` +
        `</p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:sld>`,
      "utf8"
    )
  );

  zip.writeZip(destPath);
}

/**
 * Scaffolds a schema-valid GameMaker LTS 2026 `.yyz` archive (with `Room1` + 1 empty sound)
 * when local `ProjectTool.exe` is installed, or falls back to a minimal synthetic `.yyz`.
 */
function buildSyntheticGameMakerYyz(params: {
  destYyzPath: string;
  tmpRoot: string;
  projectToolPath: string;
}): { isRealScaffold: boolean } {
  if (params.projectToolPath && fs.existsSync(params.projectToolPath)) {
    const scaffoldDir = path.join(params.tmpRoot, "scaffold_gm_sd");
    fs.mkdirSync(scaffoldDir, { recursive: true });
    const ptRes = spawnSync(
      params.projectToolPath,
      ["PROJECT", "NEW", "NAME=ShowdownGmTest", `DESTINATION=${scaffoldDir}`],
      { encoding: "utf8", windowsHide: true, shell: false, timeout: 30_000 }
    );
    assert.equal(
      ptRes.status,
      0,
      `ProjectTool PROJECT NEW failed: ${ptRes.stderr || ptRes.stdout}`
    );

    const findYyp = (d: string): string => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isFile() && e.name.toLowerCase().endsWith(".yyp")) return p;
        if (e.isDirectory()) {
          const sub = findYyp(p);
          if (sub) return sub;
        }
      }
      return "";
    };

    const genYypPath = findYyp(scaffoldDir);
    assert.ok(genYypPath, "ProjectTool must create a .yyp file");
    const genProjRoot = path.dirname(genYypPath);
    const genYypName = path.basename(genYypPath);
    const genProjStem = path.parse(genYypName).name;

    const roomDir = path.join(genProjRoot, "rooms", "Room1");
    fs.mkdirSync(roomDir, { recursive: true });
    fs.writeFileSync(
      path.join(roomDir, "Room1.yy"),
      JSON.stringify({
        $GMRoom: "v1",
        "%Name": "Room1",
        creationCodeFile: "",
        inheritCode: false,
        inheritCreationOrder: false,
        inheritLayers: false,
        instanceCreationOrder: [],
        isDnd: false,
        layers: [
          {
            $GMRBackgroundLayer: "",
            "%Name": "Background",
            animationFPS: 15,
            animationSpeedType: 0,
            colour: 4278190080,
            depth: 100,
            effectEnabled: true,
            effectType: null,
            gridX: 32,
            gridY: 32,
            hierarchyFrozen: false,
            hspeed: 0,
            htiled: false,
            inheritLayerDepth: false,
            inheritLayerSettings: false,
            inheritSubLayers: true,
            inheritVisibility: true,
            layers: [],
            name: "Background",
            properties: [],
            resourceType: "GMRBackgroundLayer",
            resourceVersion: "2.0",
            spriteId: null,
            stretch: false,
            userdefinedAnimFPS: false,
            userdefinedDepth: false,
            visible: true,
            vspeed: 0,
            vtiled: false,
            x: 0,
            y: 0,
          },
        ],
        name: "Room1",
        parent: { name: genProjStem, path: genYypName },
        parentRoom: null,
        physicsSettings: {
          inheritPhysicsSettings: false,
          PhysicsWorld: false,
          PhysicsWorldGravityX: 0,
          PhysicsWorldGravityY: 10,
          PhysicsWorldPixToMetres: 0.1,
        },
        resourceType: "GMRoom",
        resourceVersion: "2.0",
        roomSettings: {
          Height: 540,
          inheritRoomSettings: false,
          persistent: false,
          Width: 960,
        },
        sequenceId: null,
        views: [],
        viewSettings: {
          clearDisplayBuffer: true,
          clearViewBackground: false,
          enableViews: false,
          inheritViewSettings: false,
        },
        volume: 1,
      }),
      "utf8"
    );

    const sndDir = path.join(genProjRoot, "sounds", "snd_empty_sd");
    fs.mkdirSync(sndDir, { recursive: true });
    fs.writeFileSync(
      path.join(sndDir, "snd_empty_sd.yy"),
      JSON.stringify({
        $GMSound: "v2",
        "%Name": "snd_empty_sd",
        audioGroupId: { name: "audiogroup_default", path: "audiogroups/audiogroup_default" },
        bitDepth: 1,
        channelFormat: 0,
        compression: 0,
        compressionQuality: 4,
        conversionMode: 0,
        duration: 0,
        exportDir: "",
        name: "snd_empty_sd",
        parent: { name: genProjStem, path: genYypName },
        preload: false,
        resourceType: "GMSound",
        resourceVersion: "2.0",
        sampleRate: 44100,
        soundFile: "",
        volume: 1,
      }),
      "utf8"
    );

    const rawYyp = fs.readFileSync(genYypPath, "utf8");
    let patchedYyp = rawYyp.replace(
      /"resources"\s*:\s*\[/,
      `"resources":[{"id":{"name":"Room1","path":"rooms/Room1/Room1.yy"}},{"id":{"name":"snd_empty_sd","path":"sounds/snd_empty_sd/snd_empty_sd.yy"}},`
    );
    patchedYyp = patchedYyp.replace(
      /"RoomOrderNodes"\s*:\s*\[/,
      `"RoomOrderNodes":[{"roomId":{"name":"Room1","path":"rooms/Room1/Room1.yy"}},`
    );
    fs.writeFileSync(genYypPath, patchedYyp, "utf8");

    const sz = new AdmZip();
    const addDirToZip = (dir: string, relBase: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, e.name);
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        if (e.isDirectory()) {
          addDirToZip(fp, rel);
        } else if (e.isFile()) {
          sz.addFile(rel, fs.readFileSync(fp));
        }
      }
    };
    addDirToZip(genProjRoot, "");
    sz.writeZip(params.destYyzPath);
    return { isRealScaffold: true };
  }

  const fallbackZip = new AdmZip();
  fallbackZip.addFile("ShowdownGmTest.yyp", Buffer.from('{"name":"ShowdownGmTest"}', "utf8"));
  fallbackZip.writeZip(params.destYyzPath);
  return { isRealScaffold: false };
}

async function assertNavbarAndOverflow(page: Page, vpLabel: string): Promise<void> {
  const issues = await page.evaluate(() => {
    const probs: string[] = [];
    const links = Array.from(document.querySelectorAll("header.mindx-navbar nav a"));
    for (const a of links) {
      const r = a.getBoundingClientRect();
      if (r.height > 60) {
        probs.push(`Nav wrapped (${Math.round(r.height)}px): ${a.textContent?.trim()}`);
      }
    }
    if (document.documentElement.scrollWidth > window.innerWidth + 1) {
      probs.push(
        `Horizontal overflow: ${document.documentElement.scrollWidth} > ${window.innerWidth}`
      );
    }
    return probs;
  });
  assert.deepEqual(
    issues,
    [],
    `[SD-04] TopNavbar & overflow (${vpLabel}): ${issues.join("; ")}`
  );
}

async function assertWcagContrast(page: Page, themeLabel: string): Promise<void> {
  const bad = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const toRgba = (str: string) => {
      if (!str || str === "transparent") return null;
      const m = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] !== undefined ? +m[4] : 1 };
      if (!ctx) return null;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = str;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    };
    const over = (
      fg: { r: number; g: number; b: number; a: number },
      bg: { r: number; g: number; b: number }
    ) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a),
      g: fg.g * fg.a + bg.g * (1 - fg.a),
      b: fg.b * fg.a + bg.b * (1 - fg.a),
    });
    const lum = (c: { r: number; g: number; b: number }) => {
      const lin = [c.r, c.g, c.b].map((v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const bgOf = (el: Element | null) => {
      const layers: Array<{ r: number; g: number; b: number; a: number }> = [];
      let cur: Element | null = el;
      while (cur) {
        const bg = toRgba(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0) layers.push(bg);
        cur = cur.parentElement;
      }
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      let acc = isDark ? { r: 11, g: 18, b: 36 } : { r: 220, g: 230, b: 242 };
      for (let i = layers.length - 1; i >= 0; i--) acc = over(layers[i], acc);
      return acc;
    };

    const targets = Array.from(document.querySelectorAll("[data-testid^='dd-']:not(:disabled)"));
    const failures: string[] = [];
    for (const el of targets) {
      if (
        el.tagName === "IMG" ||
        el.tagName === "INPUT" ||
        el.tagName === "CANVAS" ||
        el.tagName === "SVG" ||
        el.tagName === "DETAILS"
      ) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || cs.display === "none") continue;
      const txt = (el.textContent || "").trim();
      if (!txt) continue;

      const fgRaw = toRgba(cs.color);
      if (!fgRaw) continue;
      const bg = bgOf(el);
      const fg = fgRaw.a < 1 ? over(fgRaw, bg) : fgRaw;
      const l1 = lum(fg);
      const l2 = lum(bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio < 4.5) {
        failures.push(
          `${el.getAttribute("data-testid")} ("${txt.slice(0, 28)}"): ${ratio.toFixed(2)}`
        );
      }
    }
    return failures;
  });
  assert.deepEqual(bad, [], `[SD-04] WCAG AA >= 4.5 (${themeLabel}): ${bad.join("; ")}`);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sd-v3915-"));
  const outsideSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), "mindx-sd-outside-"));
  const tmpConfigDir = path.join(tmpRoot, "config");
  const tmpDbPath = path.join(tmpRoot, "test_sd_v3915.db");
  const tmpRunningClassesPath = path.join(tmpRoot, "running_classes.json");
  const spckBaseDir = path.join(tmpRoot, "MINDX_SPCK_FINAL");

  fs.mkdirSync(tmpConfigDir, { recursive: true });
  fs.mkdirSync(spckBaseDir, { recursive: true });

  const realConfigDir = path.join(process.cwd(), "data", "config");
  for (const cfgFile of [
    "courses_syllabus.json",
    "quick_tags.json",
    "default-spck-thumbnail.png",
  ]) {
    const srcPath = path.join(realConfigDir, cfgFile);
    if (fs.existsSync(srcPath)) {
      fs.copyFileSync(srcPath, path.join(tmpConfigDir, cfgFile));
    }
  }

  // Isolate BEFORE importing server/DB modules
  process.env.ALLOWED_LOCAL_DIRS = tmpRoot;
  process.env.MINDX_ALLOWED_EXTRA_PATHS = tmpRoot;
  process.env.MINDX_DB_PATH = tmpDbPath;
  process.env.MINDX_CONFIG_DIR = tmpConfigDir;
  process.env.MINDX_RUNNING_CLASSES_PATH = tmpRunningClassesPath;
  process.env.MINDX_DEMO_LAUNCH_DRY_RUN = "1";
  process.env.MINDX_DEMO_ALLOW_PYTHON_IN_DRY_RUN = "1";

  const {
    classSessionRepo,
    closeDb,
    demoDayRepo,
    spckUploadRepo,
    studentRepo,
  } = await import("../src/lib/db/sqlite");
  const { saveRunningClasses } = await import("../src/lib/db/json-config");
  const { computeStudentFolderContentDigest } = await import(
    "../src/lib/local-files/spck-scanner"
  );
  const { detectLocalGameMakerToolchain } = await import(
    "../src/lib/gxgames/gamemaker-packager"
  );
  const { normalizeOnlineSlidePresentationUrl } = await import(
    "../src/lib/demo-day/demo-day-helpers"
  );
  const { inspectClassDemoDayState } = await import(
    "../src/lib/demo-day/demo-day-inspector"
  );
  const {
    stageGameMakerProjectToTemp,
    stopActiveDemoProcesses,
  } = await import("../src/lib/demo-day/demo-day-launcher");
  const {
    GM_WASM_CACHE_ROOT,
    buildOrGetGameMakerLocalWasm,
    computeGameMakerSourceFingerprint,
    computeGameMakerWasmCacheKey,
    getCachedGameMakerWasmDir,
  } = await import("../src/lib/demo-day/demo-gm-local-runner");
  const {
    classifyPythonFile,
    installAllowedDemoPythonPackages,
    resetDemoPythonCacheForTests,
    scanStudentPythonImports,
  } = await import("../src/lib/demo-day/demo-python-runner");
  const { stageZipArchiveToTemp } = await import(
    "../src/lib/demo-day/demo-archive-stager"
  );
  const { parsePptxForBrowserViewer } = await import(
    "../src/lib/demo-day/demo-pptx-parser"
  );
  const {
    closeDemoWebPreviewServer,
    ensureLocalSlidePdfPreviewUrl,
    ensureStudentFilePreviewUrl,
    ensureStudentWebPreviewUrl,
  } = await import("../src/lib/demo-day/demo-web-preview-server");
  const { POST: preflightPOST } = await import(
    "../src/app/api/demo-day/preflight/route"
  );

  let nextServer: ChildProcess | null = null;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  const serverLogs: string[] = [];
  const nextEnvPath = path.join(process.cwd(), "next-env.d.ts");
  const origNextEnvDts = fs.existsSync(nextEnvPath) ? fs.readFileSync(nextEnvPath) : null;
  const testPort = 3097;
  const runUid = `${process.pid}-${Date.now()}`;
  const e2eDistRel = `.next/e2e-sd3915-${runUid}`;
  const e2eDistAbs = path.join(process.cwd(), e2eDistRel);
  const e2eTsconfigRel = `.next/e2e-tsconfig-sd3915-${runUid}.json`;
  const e2eTsconfigAbs = path.join(process.cwd(), e2eTsconfigRel);
  let createdE2eDist = false;
  let createdE2eTsconfig = false;
  const createdTempArtifactDirs: string[] = [];

  const localHeaders = {
    "Content-Type": "application/json",
    Origin: "http://127.0.0.1:3000",
    Host: "127.0.0.1:3000",
  };

  try {
    console.log("🚀 BẮT ĐẦU KIỂM THỬ SHOWDOWN v3.9.15 (Khu vực cô lập):", tmpRoot);

    const gmClassId = "VT-C4K-GI99";
    const pyClassId = "VT-C4K-CSI99";
    const robClassId = "VT-ROB-SEMIA99";

    saveRunningClasses([
      { classCode: gmClassId, courseName: "GI - GameMaker Intensive", status: "Running" },
      { classCode: pyClassId, courseName: "CSI - Computer Scientist Intensive", status: "Running" },
      { classCode: robClassId, courseName: "SemiA - Robotics Semi-Advanced", status: "Running" },
    ]);

    for (const cid of [gmClassId, pyClassId, robClassId]) {
      classSessionRepo.upsert({
        classId: cid,
        className: cid,
        sessionId: `${cid}_SESS_14`,
        sessionNumber: 14,
        topic: "Demo Day Showdown",
        date: "2026-12-12",
      });
    }

    // -------------------------------------------------------------------------
    // Seed Class 1: GameMaker (`VT-C4K-GI99`)
    // -------------------------------------------------------------------------
    const gmClassDir = path.join(spckBaseDir, gmClassId);
    const gmStu1Dir = path.join(gmClassDir, "Nguyen Minh Khoi");
    const gmStu2Dir = path.join(gmClassDir, "Tran Gia Bao");
    const gmStu3Dir = path.join(gmClassDir, "Le Khanh An");
    for (const d of [gmStu1Dir, gmStu2Dir, gmStu3Dir]) {
      fs.mkdirSync(path.join(d, "_spck_owner_uploads"), { recursive: true });
      fs.writeFileSync(path.join(d, "_spck_owner_uploads", "thumb_01.png"), VALID_1X1_PNG);
    }

    const toolchain = detectLocalGameMakerToolchain();
    const gmStu1YyzPath = path.join(gmStu1Dir, "space_showdown.yyz");
    const scaffoldRes = buildSyntheticGameMakerYyz({
      destYyzPath: gmStu1YyzPath,
      tmpRoot,
      projectToolPath: toolchain.projectToolPath,
    });
    const gmStu1PptxPath = path.join(gmStu1Dir, "BaoCaoKhoi.pptx");
    writeMinimalValidPptx(gmStu1PptxPath);

    // Secondary students for wheel slices
    const dummyYyzZip = new AdmZip();
    dummyYyzZip.addFile("MiniGame.yyp", Buffer.from('{"name":"MiniGame"}', "utf8"));
    dummyYyzZip.writeZip(path.join(gmStu2Dir, "bao_game.yyz"));
    dummyYyzZip.writeZip(path.join(gmStu3Dir, "an_game.yyz"));

    studentRepo.upsert({
      studentId: "STU_GM_01",
      classId: gmClassId,
      fullName: "Nguyễn Minh Khôi",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_GM_02",
      classId: gmClassId,
      fullName: "Trần Gia Bảo",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_GM_03",
      classId: gmClassId,
      fullName: "Lê Khánh An",
      isActive: 1,
    });

    spckUploadRepo.upsert({
      classId: gmClassId,
      studentId: "STU_GM_01",
      localFolderPath: gmStu1Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Chiến Binh Vũ Trụ — Buổi 14 - Nguyễn Minh Khôi",
      baseProjectTitle: "Chiến Binh Vũ Trụ",
      thumbnailPath: path.join(gmStu1Dir, "_spck_owner_uploads", "thumb_01.png"),
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([gmStu1YyzPath]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([
        { name: "Chơi Game GX.games", url: "https://gx.games/games/gx-demo-khoi-99" },
      ]),
      gxGamesGameId: "gx-demo-khoi-99",
      gxGamesStudioId: "studio-mindx-demo",
      gxGamesLastVersion: "1.0.0.0",
      teacherComment: "Game hoàn thiện tốt.",
      status: "VERIFIED",
    });

    spckUploadRepo.upsert({
      classId: gmClassId,
      studentId: "STU_GM_02",
      localFolderPath: gmStu2Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Đua Xe Cao Tốc",
      baseProjectTitle: "Đua Xe Cao Tốc",
      thumbnailPath: path.join(gmStu2Dir, "_spck_owner_uploads", "thumb_01.png"),
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([path.join(gmStu2Dir, "bao_game.yyz")]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([
        {
          name: "Slide thuyết trình",
          url: "https://docs.google.com/presentation/d/testDeck123/edit?usp=sharing",
        },
        { name: "GX.games", url: "https://gx.games/games/gx-demo-bao-99" },
      ]),
      gxGamesGameId: "gx-demo-bao-99",
      teacherComment: "Tốt.",
      status: "VERIFIED",
    });

    spckUploadRepo.upsert({
      classId: gmClassId,
      studentId: "STU_GM_03",
      localFolderPath: gmStu3Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Hiệp Sĩ Mê Cung",
      baseProjectTitle: "Hiệp Sĩ Mê Cung",
      thumbnailPath: path.join(gmStu3Dir, "_spck_owner_uploads", "thumb_01.png"),
      screenshotsJson: "[]",
      attachmentsJson: JSON.stringify([path.join(gmStu3Dir, "an_game.yyz")]),
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([
        { name: "Slide Canva", url: "https://www.canva.com/design/DAKHANHAN/view" },
      ]),
      teacherComment: "Tốt.",
      status: "VERIFIED",
    });

    // -------------------------------------------------------------------------
    // Seed Class 2: Python (`VT-C4K-CSI99`)
    // -------------------------------------------------------------------------
    const pyClassDir = path.join(spckBaseDir, pyClassId);
    const pyStu1Dir = path.join(pyClassDir, "Pham Hoang Nam");
    const pyStu2Dir = path.join(pyClassDir, "Do Minh Thu");
    fs.mkdirSync(path.join(pyStu1Dir, ".venv"), { recursive: true });
    fs.mkdirSync(path.join(pyStu1Dir, "local_pkg"), { recursive: true });
    fs.mkdirSync(pyStu2Dir, { recursive: true });

    const fPyGui = path.join(pyStu1Dir, "gui_app.py");
    const fPyConsole = path.join(pyStu1Dir, "console_app.py");
    const fPyStreamlit = path.join(pyStu1Dir, "app.py");
    const fPyFastApi = path.join(pyStu1Dir, "api_server.py");
    const fPyFlask = path.join(pyStu1Dir, "flask_server.py");
    const fPyLocalHelper = path.join(pyStu1Dir, "local_helper.py");
    const fPyBroken = path.join(pyStu1Dir, "broken_syntax.py");

    fs.writeFileSync(
      fPyGui,
      "from PyQt6.QtWidgets import QApplication\nimport local_helper\n",
      "utf8"
    );
    fs.writeFileSync(
      fPyConsole,
      "name = input('Nhap ten: ')\nprint('Xin chao', name)\n",
      "utf8"
    );
    fs.writeFileSync(
      fPyStreamlit,
      [
        "import os, sys, json",
        "import streamlit as st",
        "import cv2",
        "import unknown_demo_pkg_999",
        "from local_pkg import helper_fn",
        "st.set_page_config(page_title='Showdown AI')",
        "st.title('AI Demo')",
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      fPyFastApi,
      "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/')\ndef root(): return {'ok': True}\n",
      "utf8"
    );
    fs.writeFileSync(
      fPyFlask,
      "from flask import Flask\napp = Flask(__name__)\n",
      "utf8"
    );
    fs.writeFileSync(fPyLocalHelper, "def add(a, b):\n    return a + b\n", "utf8");
    fs.writeFileSync(
      path.join(pyStu1Dir, "local_pkg", "helper_fn.py"),
      "VALUE = 42\n",
      "utf8"
    );
    fs.writeFileSync(fPyBroken, "def broken_func(:\n    return 1\n", "utf8");
    // Decoy inside .venv must be completely skipped by scanner
    fs.writeFileSync(
      path.join(pyStu1Dir, ".venv", "ignored_bad.py"),
      "import decoy_venv_pkg\ndef bad(:\n",
      "utf8"
    );

    // Student 2: clean script + PDF slide + .sb3 + .html for preview server tests
    fs.writeFileSync(
      path.join(pyStu2Dir, "main.py"),
      "import json\nprint(json.dumps({'ok': True}))\n",
      "utf8"
    );
    const pyStu2PdfPath = path.join(pyStu2Dir, "SlideThu.pdf");
    fs.writeFileSync(pyStu2PdfPath, MINIMAL_VALID_PDF);
    const pyStu2Sb3Path = path.join(pyStu2Dir, "cat_game.sb3");
    const sb3Zip = new AdmZip();
    sb3Zip.addFile("project.json", Buffer.from('{"targets":[]}', "utf8"));
    sb3Zip.writeZip(pyStu2Sb3Path);
    fs.writeFileSync(
      path.join(pyStu2Dir, "page.html"),
      "<!doctype html><html><body><h1>Web</h1></body></html>",
      "utf8"
    );

    studentRepo.upsert({
      studentId: "STU_PY_01",
      classId: pyClassId,
      fullName: "Phạm Hoàng Nam",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_PY_02",
      classId: pyClassId,
      fullName: "Đỗ Minh Thư",
      isActive: 1,
    });

    spckUploadRepo.upsert({
      classId: pyClassId,
      studentId: "STU_PY_01",
      localFolderPath: pyStu1Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Trợ Lý AI Streamlit",
      baseProjectTitle: "Trợ Lý AI Streamlit",
      thumbnailPath: path.join(tmpConfigDir, "default-spck-thumbnail.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt.",
      status: "VERIFIED",
    });
    spckUploadRepo.upsert({
      classId: pyClassId,
      studentId: "STU_PY_02",
      localFolderPath: pyStu2Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Quản Lý Thư Viện",
      baseProjectTitle: "Quản Lý Thư Viện",
      thumbnailPath: path.join(tmpConfigDir, "default-spck-thumbnail.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: "[]",
      teacherComment: "Tốt.",
      status: "VERIFIED",
    });

    // -------------------------------------------------------------------------
    // Seed Class 3: Robotics (`VT-ROB-SEMIA99`)
    // -------------------------------------------------------------------------
    const robClassDir = path.join(spckBaseDir, robClassId);
    const robStu1Dir = path.join(robClassDir, "Vu Hai Dang");
    const robStu2Dir = path.join(robClassDir, "Hoang Gia Han");
    fs.mkdirSync(robStu1Dir, { recursive: true });
    fs.mkdirSync(robStu2Dir, { recursive: true });

    fs.writeFileSync(path.join(robStu1Dir, "robot_front.png"), VALID_1X1_PNG);
    fs.writeFileSync(path.join(robStu1Dir, "robot_side.png"), VALID_1X1_PNG);
    fs.writeFileSync(path.join(robStu1Dir, "robot_arena.png"), VALID_1X1_PNG);
    fs.writeFileSync(path.join(robStu2Dir, "bot_01.png"), VALID_1X1_PNG);
    fs.writeFileSync(path.join(robStu2Dir, "bot_02.png"), VALID_1X1_PNG);

    studentRepo.upsert({
      studentId: "STU_ROB_01",
      classId: robClassId,
      fullName: "Vũ Hải Đăng",
      isActive: 1,
    });
    studentRepo.upsert({
      studentId: "STU_ROB_02",
      classId: robClassId,
      fullName: "Hoàng Gia Hân",
      isActive: 1,
    });

    spckUploadRepo.upsert({
      classId: robClassId,
      studentId: "STU_ROB_01",
      localFolderPath: robStu1Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Robot Cứu Hộ Thông Minh",
      baseProjectTitle: "Robot Cứu Hộ Thông Minh",
      thumbnailPath: path.join(robStu1Dir, "robot_front.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([
        { name: "Slide Canva", url: "https://www.canva.com/design/DAROBOT1/view" },
      ]),
      teacherComment: "Lắp ráp chắc chắn.",
      status: "VERIFIED",
    });
    spckUploadRepo.upsert({
      classId: robClassId,
      studentId: "STU_ROB_02",
      localFolderPath: robStu2Dir,
      matchScore: 1,
      isConfirmedByTeacher: 1,
      projectTitle: "Xe Tự Hành Dò Line",
      baseProjectTitle: "Xe Tự Hành Dò Line",
      thumbnailPath: path.join(robStu2Dir, "bot_01.png"),
      screenshotsJson: "[]",
      attachmentsJson: "[]",
      youtubeUrlsJson: "[]",
      relatedLinksJson: JSON.stringify([
        { name: "Slide Canva", url: "https://www.canva.com/design/DAROBOT2/view" },
      ]),
      teacherComment: "Tốt.",
      status: "VERIFIED",
    });

    // =========================================================================
    // [SD-01] GameMaker 2-Tier (GX.games Primary + Chạy từ máy Offline WASM)
    // =========================================================================
    console.log("\n[SD-01] Kiểm tra GameMaker 2 tầng (GX.games chính + Offline WASM COOP/COEP)...");

    const gmState = await inspectClassDemoDayState(gmClassId);
    const gmStu1 = gmState.students.find((s) => s.studentId === "STU_GM_01");
    assert.ok(gmStu1, "[SD-01] Phải tìm thấy STU_GM_01");
    assert.equal(gmStu1.product.kind, "GAMEMAKER_GX", "[SD-01] Sản phẩm chính phải là GAMEMAKER_GX");
    assert.equal(
      gmStu1.product.url,
      "https://gx.games/games/gx-demo-khoi-99",
      "[SD-01] URL chính phải trỏ đúng GX.games"
    );
    assert.ok(
      gmStu1.localFallbackProduct,
      "[SD-01] Phải có localFallbackProduct để chạy từ máy khi mạng yếu"
    );
    assert.equal(
      gmStu1.localFallbackProduct?.relPath,
      "space_showdown.yyz",
      "[SD-01] localFallbackProduct phải trỏ đúng tệp .yyz cục bộ"
    );

    const origYyzHash = sha256File(gmStu1YyzPath);

    if (toolchain.installed && scaffoldRes.isRealScaffold) {
      const build1 = await buildOrGetGameMakerLocalWasm({
        classId: gmClassId,
        studentId: "STU_GM_01",
        studentRootDir: gmStu1Dir,
        relPath: "space_showdown.yyz",
        timeoutMs: 120_000,
      });
      createdTempArtifactDirs.push(build1.wasmDir);

      assert.equal(build1.reusedCache, false, "[SD-01] Lần build đầu phải biên dịch mới");
      assert.ok(
        build1.patchedSoundsCount >= 1,
        "[SD-01] Phải tự vá âm thanh trống bằng WAV im lặng chỉ trên bản tạm"
      );
      assert.match(
        build1.previewUrl,
        /^http:\/\/127\.0\.0\.1:\d+\/gm\/[a-f0-9]{36}\/index\.html$/,
        `[SD-01] previewUrl phải khớp chuẩn /gm/<36-hex>/index.html: ${build1.previewUrl}`
      );

      const wasmRes = await fetch(build1.previewUrl);
      assert.equal(wasmRes.status, 200, "[SD-01] HTTP 200 cho GameMaker WASM index.html");
      assert.equal(
        wasmRes.headers.get("cross-origin-opener-policy"),
        "same-origin",
        "[SD-01] Thiếu header COOP same-origin"
      );
      assert.equal(
        wasmRes.headers.get("cross-origin-embedder-policy"),
        "require-corp",
        "[SD-01] Thiếu header COEP require-corp"
      );
      assert.equal(
        wasmRes.headers.get("cross-origin-resource-policy"),
        "same-origin",
        "[SD-01] Thiếu header CORP same-origin"
      );

      const build2 = await buildOrGetGameMakerLocalWasm({
        classId: gmClassId,
        studentId: "STU_GM_01",
        studentRootDir: gmStu1Dir,
        relPath: "space_showdown.yyz",
      });
      assert.equal(build2.reusedCache, true, "[SD-01] Lần gọi thứ 2 phải dùng lại cache");
      assert.equal(build2.wasmDir, build1.wasmDir);
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: "STU_GM_01",
          studentRootDir: gmStu1Dir,
          relPath: "space_showdown.yyz",
        }),
        build1.wasmDir
      );

      assert.equal(
        sha256File(gmStu1YyzPath),
        origYyzHash,
        "[SD-01] SHA-256 tệp .yyz gốc của học sinh phải bất biến 100%"
      );

      const gmStateCached = await inspectClassDemoDayState(gmClassId);
      const gmStu1Cached = gmStateCached.students.find((s) => s.studentId === "STU_GM_01");
      assert.equal(
        gmStu1Cached?.hasLocalGameMakerWasmCache,
        true,
        "[SD-01] Sau khi build, hasLocalGameMakerWasmCache phải bật true"
      );
      console.log(
        `   ✅ [SD-01] PASSED (Igor.exe build thật trong ${(build1.compileMs / 1000).toFixed(1)}s + COOP/COEP + cache reuse + 100% SHA-256)!`
      );
    } else {
      console.log(
        "   ⚠️ [SD-01] Máy không có GameMaker Igor.exe — kiểm tra fallback & xác nhận SHA-256."
      );
      assert.equal(sha256File(gmStu1YyzPath), origYyzHash);
      console.log("   ✅ [SD-01] PASSED (chế độ không có Igor.exe)!");
    }

    // =========================================================================
    // [SD-01b] P2-02: `.yyp` Project-Tree Fingerprinting & Cache Invalidation
    // (Editing ONLY Step_0.gml with same byte length & same mtime, OR editing
    //  ONLY a sprite PNG invalidates WASM cache; temp/cache dirs & symlinks skipped)
    // =========================================================================
    console.log(
      "\n[SD-01b] Kiểm tra P2-02: sửa Step_0.gml (cùng dung lượng/mtime) hoặc sprite trong dự án .yyp phải hủy cache WASM..."
    );
    {
      const yypStuDir = path.join(gmClassDir, "YypCacheTestStudent");
      const yypProjDir = path.join(yypStuDir, "MyYypGame");
      fs.mkdirSync(yypProjDir, { recursive: true });

      if (toolchain.installed && scaffoldRes.isRealScaffold) {
        new AdmZip(gmStu1YyzPath).extractAllTo(yypProjDir, true);
      } else {
        fs.writeFileSync(
          path.join(yypProjDir, "ShowdownGmTest.yyp"),
          JSON.stringify({ name: "ShowdownGmTest", resources: [] }),
          "utf8"
        );
      }

      const yypName = fs
        .readdirSync(yypProjDir)
        .find((f) => f.toLowerCase().endsWith(".yyp"));
      assert.ok(yypName, "[SD-01b] Phải có tệp .yyp trong thư mục dự án thử nghiệm");
      const yypFilePath = path.join(yypProjDir, yypName);
      const yypRelPath = `MyYypGame/${yypName}`;

      // Add a GML script + root main.gml + sprite PNG + nested `sprites/cache/frame.png`
      // + ignored root-only cache & VCS directories
      const stepGmlPath = path.join(yypProjDir, "objects", "Obj_player", "Step_0.gml");
      const mainGmlPath = path.join(yypProjDir, "main.gml");
      const spritePngPath = path.join(yypProjDir, "sprites", "spr_hero", "hero.png");
      const nestedCacheFramePath = path.join(yypProjDir, "sprites", "cache", "frame.png");
      fs.mkdirSync(path.dirname(stepGmlPath), { recursive: true });
      fs.mkdirSync(path.dirname(spritePngPath), { recursive: true });
      fs.mkdirSync(path.dirname(nestedCacheFramePath), { recursive: true });
      fs.writeFileSync(stepGmlPath, "x += 4;\n", "utf8");
      fs.writeFileSync(mainGmlPath, "old", "utf8");
      fs.writeFileSync(spritePngPath, VALID_1X1_PNG);
      fs.writeFileSync(nestedCacheFramePath, VALID_1X1_PNG);

      // Whole-second timestamp helper so `utimesSync` + `mtimeMs` checks are 100% deterministic
      // across both Windows NTFS and Linux ext4/tmpfs filesystems.
      const fixedWholeSecDate = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
      const pinWholeSecondMtime = (...files: string[]) => {
        for (const f of files) {
          fs.utimesSync(f, fixedWholeSecDate, fixedWholeSecDate);
        }
      };
      pinWholeSecondMtime(
        yypFilePath,
        stepGmlPath,
        mainGmlPath,
        spritePngPath,
        nestedCacheFramePath
      );

      // Non-source root temp/cache/VCS directories that MUST be skipped by fingerprinting & IDE staging
      for (const [relIgnored, body] of [
        [".git/HEAD", "ref: refs/heads/main\n"],
        ["node_modules/fake-pkg/index.js", "module.exports = 1;\n"],
        ["__MACOSX/._ShowdownGmTest.yyp", "apple-junk"],
        ["cache/igor_temp.bin", "cache-v1"],
      ] as const) {
        const p = path.join(yypProjDir, ...relIgnored.split("/"));
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, body, "utf8");
      }

      const seedCacheForCurrentYyp = (studentId: string) => {
        const realYyp = fs.realpathSync(yypFilePath);
        const st = fs.statSync(realYyp);
        const fp = computeGameMakerSourceFingerprint(realYyp);
        const key = computeGameMakerWasmCacheKey(gmClassId, studentId, realYyp, fp.fingerprint);
        const dir = path.join(GM_WASM_CACHE_ROOT, key);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "index.html"), "<html><body>wasm</body></html>", "utf8");
        fs.writeFileSync(
          path.join(dir, ".ready.json"),
          JSON.stringify({
            sourcePath: realYyp,
            sourceKind: fp.kind,
            sourceFingerprint: fp.fingerprint,
            fileCount: fp.fileCount,
            size: st.size,
            mtimeMs: st.mtimeMs,
            patchedSoundsCount: 0,
            compiledAt: new Date().toISOString(),
          }),
          "utf8"
        );
        createdTempArtifactDirs.push(dir);
        return { fp, dir: fs.realpathSync(dir), readyPath: path.join(dir, ".ready.json") };
      };

      const yypStudentId = "STU_GM_YYP_CACHE";
      const seeded1 = seedCacheForCurrentYyp(yypStudentId);
      assert.equal(seeded1.fp.kind, "yyp");
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        seeded1.dir,
        "[SD-01b] Cache .yyp ban đầu phải HIT"
      );

      // Modifying non-source temp/cache/VCS dirs AND symlink/junction target MUST NOT invalidate cache
      fs.writeFileSync(path.join(yypProjDir, "cache", "igor_temp.bin"), "cache-v2-changed", "utf8");
      fs.writeFileSync(path.join(yypProjDir, ".git", "HEAD"), "ref: refs/heads/dev\n", "utf8");
      fs.writeFileSync(
        path.join(yypProjDir, "node_modules", "fake-pkg", "index.js"),
        "module.exports = 999;\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(yypProjDir, "__MACOSX", "._ShowdownGmTest.yyp"),
        "apple-junk-v2",
        "utf8"
      );
      const outsideProbeFile = path.join(outsideSecretDir, "outside_secret.txt");
      fs.writeFileSync(outsideProbeFile, "SECRET_V1", "utf8");
      const junctionPath = path.join(yypProjDir, "evil_junction");
      let createdJunction = false;
      try {
        fs.symlinkSync(outsideSecretDir, junctionPath, "junction");
        createdJunction = true;
      } catch {
        // Skip junction check only if OS forbids symlinks/junctions
      }
      try {
        if (createdJunction) {
          fs.writeFileSync(outsideProbeFile, "SECRET_V2_MUTATED", "utf8");
        }
        assert.equal(
          getCachedGameMakerWasmDir({
            classId: gmClassId,
            studentId: yypStudentId,
            studentRootDir: yypStuDir,
            relPath: yypRelPath,
          }),
          seeded1.dir,
          "[SD-01b] Sửa cache/.git/node_modules/__MACOSX hoặc đích junction tuyệt đối không được làm thay đổi fingerprint"
        );
      } finally {
        if (createdJunction) {
          fs.rmSync(junctionPath, { recursive: true, force: true });
        }
      }

      // Edit ONLY Step_0.gml with EXACT SAME byte size ("x += 4;\n" -> "x += 9;\n")
      // AND restore exact whole-second mtime on BOTH Step_0.gml and the .yyp file!
      pinWholeSecondMtime(yypFilePath, stepGmlPath);
      const origYypStat = fs.statSync(yypFilePath);
      const origStepStat = fs.statSync(stepGmlPath);
      fs.writeFileSync(stepGmlPath, "x += 9;\n", "utf8");
      pinWholeSecondMtime(stepGmlPath, yypFilePath);

      assert.equal(fs.statSync(stepGmlPath).size, origStepStat.size, "[SD-01b] Step_0.gml phải giữ nguyên đúng byte size");
      assert.equal(fs.statSync(yypFilePath).size, origYypStat.size, "[SD-01b] .yyp phải giữ nguyên size");
      assert.equal(fs.statSync(yypFilePath).mtimeMs, origYypStat.mtimeMs, "[SD-01b] .yyp phải giữ nguyên mtimeMs");

      const fpAfterGmlEdit = computeGameMakerSourceFingerprint(yypFilePath);
      assert.notEqual(
        fpAfterGmlEdit.fingerprint,
        seeded1.fp.fingerprint,
        "[SD-01b] Sửa Step_0.gml (dù cùng độ dài & cùng mtime) phải đổi project-tree fingerprint"
      );
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        null,
        "[SD-01b] Cache cũ PHẢI bị hủy ngay sau khi sửa Step_0.gml"
      );

      // Re-seed cache after GML edit -> verify HIT -> then edit ONLY sprite PNG (exact same byte size & whole-second mtime)
      const seeded2 = seedCacheForCurrentYyp(yypStudentId);
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        seeded2.dir,
        "[SD-01b] Cache sau khi cập nhật GML phải HIT"
      );

      pinWholeSecondMtime(spritePngPath, yypFilePath);
      const origSpriteStat = fs.statSync(spritePngPath);
      const mutatedSpriteBuf = Buffer.from(VALID_1X1_PNG);
      mutatedSpriteBuf[mutatedSpriteBuf.length - 1] ^= 0xff;
      fs.writeFileSync(spritePngPath, mutatedSpriteBuf);
      pinWholeSecondMtime(spritePngPath, yypFilePath);

      assert.equal(fs.statSync(spritePngPath).size, origSpriteStat.size, "[SD-01b] Sprite PNG phải giữ nguyên byte size");
      assert.equal(fs.statSync(yypFilePath).mtimeMs, origYypStat.mtimeMs, "[SD-01b] .yyp phải giữ nguyên mtimeMs");

      const fpAfterSpriteEdit = computeGameMakerSourceFingerprint(yypFilePath);
      assert.notEqual(
        fpAfterSpriteEdit.fingerprint,
        seeded2.fp.fingerprint,
        "[SD-01b] Sửa sprite PNG trong dự án .yyp phải đổi project-tree fingerprint"
      );
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        null,
        "[SD-01b] Cache cũ PHẢI bị hủy ngay sau khi sửa tệp sprite"
      );

      // Legacy .ready.json missing sourceFingerprint MUST be treated as invalid cache miss
      fs.writeFileSync(spritePngPath, VALID_1X1_PNG);
      pinWholeSecondMtime(spritePngPath, yypFilePath);
      fs.writeFileSync(
        seeded2.readyPath,
        JSON.stringify({
          sourcePath: fs.realpathSync(yypFilePath),
          size: origYypStat.size,
          mtimeMs: origYypStat.mtimeMs,
          patchedSoundsCount: 0,
        }),
        "utf8"
      );
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        null,
        "[SD-01b] .ready.json cũ thiếu sourceFingerprint phải bị loại bỏ an toàn"
      );

      // (a) GameMaker IDE staging (`stageGameMakerProjectToTemp`): editing ONLY main.gml ("old" -> "new",
      //     exact same byte length & whole-second mtime) MUST invalidate cache and stage "new"!
      pinWholeSecondMtime(yypFilePath, mainGmlPath, nestedCacheFramePath);
      const ideStage1 = stageGameMakerProjectToTemp({
        classId: gmClassId,
        studentId: yypStudentId,
        studentRootDir: yypStuDir,
        relPath: yypRelPath,
      });
      const ideStageDir = path.dirname(ideStage1.stagedYypPath);
      createdTempArtifactDirs.push(ideStageDir);
      assert.equal(ideStage1.reusedCache, false, "[SD-01b] IDE stage lần 1 phải tạo bản tạm mới");
      assert.equal(
        fs.readFileSync(path.join(ideStageDir, "main.gml"), "utf8"),
        "old",
        "[SD-01b] Bản tạm IDE lần 1 phải chứa main.gml = 'old'"
      );
      assert.equal(
        fs.existsSync(path.join(ideStageDir, "cache")),
        false,
        "[SD-01b] Thư mục cache/ ở root phải được bỏ qua khi stage IDE"
      );
      assert.ok(
        fs.existsSync(path.join(ideStageDir, "sprites", "cache", "frame.png")),
        "[SD-01b] Tệp asset lồng nhau sprites/cache/frame.png PHẢI được sao chép vào bản tạm IDE"
      );

      const ideStage2 = stageGameMakerProjectToTemp({
        classId: gmClassId,
        studentId: yypStudentId,
        studentRootDir: yypStuDir,
        relPath: yypRelPath,
      });
      assert.equal(ideStage2.reusedCache, true, "[SD-01b] IDE stage lần 2 khi không đổi phải HIT cache");
      assert.equal(ideStage2.stagedYypPath, ideStage1.stagedYypPath);

      const origMainStat = fs.statSync(mainGmlPath);
      const origYypForIdeStat = fs.statSync(yypFilePath);
      fs.writeFileSync(mainGmlPath, "new", "utf8");
      pinWholeSecondMtime(mainGmlPath, yypFilePath);
      assert.equal(fs.statSync(mainGmlPath).size, origMainStat.size, "[SD-01b] main.gml phải giữ nguyên 3 byte");
      assert.equal(fs.statSync(mainGmlPath).mtimeMs, origMainStat.mtimeMs, "[SD-01b] main.gml phải giữ nguyên mtimeMs");
      assert.equal(fs.statSync(yypFilePath).mtimeMs, origYypForIdeStat.mtimeMs, "[SD-01b] .yyp phải giữ nguyên mtimeMs");

      const ideStage3 = stageGameMakerProjectToTemp({
        classId: gmClassId,
        studentId: yypStudentId,
        studentRootDir: yypStuDir,
        relPath: yypRelPath,
      });
      assert.equal(
        ideStage3.reusedCache,
        false,
        "[SD-01b] Sửa main.gml ('old' -> 'new', cùng độ dài & cùng mtime) PHẢI hủy cache stage IDE"
      );
      assert.equal(
        fs.readFileSync(path.join(path.dirname(ideStage3.stagedYypPath), "main.gml"), "utf8"),
        "new",
        "[SD-01b] Bản tạm IDE sau khi sửa main.gml PHẢI chứa nội dung 'new'"
      );

      // Legacy IDE `.ready.json` lacking sourceFingerprint MUST be rejected and rebuilt
      const ideReadyPath = path.join(path.dirname(ideStage3.stagedYypPath), ".ready.json");
      fs.writeFileSync(
        ideReadyPath,
        JSON.stringify({
          sourcePath: fs.realpathSync(yypFilePath),
          size: origYypForIdeStat.size,
          mtimeMs: origYypForIdeStat.mtimeMs,
          stagedYypPath: ideStage3.stagedYypPath,
        }),
        "utf8"
      );
      const ideStageAfterLegacy = stageGameMakerProjectToTemp({
        classId: gmClassId,
        studentId: yypStudentId,
        studentRootDir: yypStuDir,
        relPath: yypRelPath,
      });
      assert.equal(
        ideStageAfterLegacy.reusedCache,
        false,
        "[SD-01b] IDE .ready.json legacy thiếu sourceFingerprint phải bị loại bỏ & dựng lại"
      );
      const ideReadyMeta = JSON.parse(fs.readFileSync(ideReadyPath, "utf8")) as {
        sourceKind?: string;
        sourceFingerprint?: string;
      };
      assert.equal(ideReadyMeta.sourceKind, "yyp");
      assert.equal(
        ideReadyMeta.sourceFingerprint,
        computeGameMakerSourceFingerprint(yypFilePath).fingerprint
      );

      // (b) Editing ONLY `sprites/cache/frame.png` (nested `cache` folder at depth > 0, same length & mtime)
      //     MUST invalidate BOTH WASM fingerprint/cache AND IDE staging cache!
      const seededBeforeNestedCache = seedCacheForCurrentYyp(yypStudentId);
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        seededBeforeNestedCache.dir,
        "[SD-01b] WASM cache phải HIT trước khi sửa sprites/cache/frame.png"
      );
      assert.equal(
        stageGameMakerProjectToTemp({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }).reusedCache,
        true,
        "[SD-01b] IDE stage cache phải HIT trước khi sửa sprites/cache/frame.png"
      );

      pinWholeSecondMtime(nestedCacheFramePath, yypFilePath);
      const origNestedFrameStat = fs.statSync(nestedCacheFramePath);
      const mutatedNestedFrameBuf = Buffer.from(VALID_1X1_PNG);
      mutatedNestedFrameBuf[mutatedNestedFrameBuf.length - 1] ^= 0x55;
      fs.writeFileSync(nestedCacheFramePath, mutatedNestedFrameBuf);
      pinWholeSecondMtime(nestedCacheFramePath, yypFilePath);

      assert.equal(
        fs.statSync(nestedCacheFramePath).size,
        origNestedFrameStat.size,
        "[SD-01b] sprites/cache/frame.png phải giữ nguyên byte size"
      );
      assert.equal(
        fs.statSync(nestedCacheFramePath).mtimeMs,
        origNestedFrameStat.mtimeMs,
        "[SD-01b] sprites/cache/frame.png phải giữ nguyên mtimeMs"
      );
      assert.equal(
        fs.statSync(yypFilePath).mtimeMs,
        origYypForIdeStat.mtimeMs,
        "[SD-01b] .yyp phải giữ nguyên mtimeMs"
      );

      const fpAfterNestedCacheEdit = computeGameMakerSourceFingerprint(yypFilePath);
      assert.notEqual(
        fpAfterNestedCacheEdit.fingerprint,
        seededBeforeNestedCache.fp.fingerprint,
        "[SD-01b] Sửa sprites/cache/frame.png PHẢI làm đổi sourceFingerprint (không bỏ qua thư mục cache lồng nhau)"
      );
      assert.equal(
        getCachedGameMakerWasmDir({
          classId: gmClassId,
          studentId: yypStudentId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        }),
        null,
        "[SD-01b] Sửa sprites/cache/frame.png PHẢI hủy cache WASM"
      );
      const ideStageAfterNestedCache = stageGameMakerProjectToTemp({
        classId: gmClassId,
        studentId: yypStudentId,
        studentRootDir: yypStuDir,
        relPath: yypRelPath,
      });
      assert.equal(
        ideStageAfterNestedCache.reusedCache,
        false,
        "[SD-01b] Sửa sprites/cache/frame.png PHẢI hủy cache stage IDE"
      );
      assert.deepEqual(
        fs.readFileSync(
          path.join(path.dirname(ideStageAfterNestedCache.stagedYypPath), "sprites", "cache", "frame.png")
        ),
        mutatedNestedFrameBuf,
        "[SD-01b] Bản tạm IDE sau khi sửa sprites/cache/frame.png phải chứa đúng dữ liệu ảnh mới"
      );

      // Real Igor.exe compile on .yyp -> cache HIT -> edit Step_0.gml -> cache MISS & recompile
      if (toolchain.installed && scaffoldRes.isRealScaffold) {
        const yypRealId = "STU_GM_YYP_REAL";
        const yypBuild1 = await buildOrGetGameMakerLocalWasm({
          classId: gmClassId,
          studentId: yypRealId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
          timeoutMs: 120_000,
        });
        createdTempArtifactDirs.push(yypBuild1.wasmDir);
        assert.equal(yypBuild1.reusedCache, false);

        const yypBuild2 = await buildOrGetGameMakerLocalWasm({
          classId: gmClassId,
          studentId: yypRealId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
        });
        assert.equal(yypBuild2.reusedCache, true);
        assert.equal(yypBuild2.wasmDir, yypBuild1.wasmDir);

        // Edit ONLY Step_0.gml (same length & whole-second mtime) -> must invalidate cache and recompile
        pinWholeSecondMtime(stepGmlPath, yypFilePath);
        const stBefore = fs.statSync(stepGmlPath);
        const yypBefore = fs.statSync(yypFilePath);
        fs.writeFileSync(stepGmlPath, "x += 7;\n", "utf8");
        pinWholeSecondMtime(stepGmlPath, yypFilePath);
        assert.equal(fs.statSync(stepGmlPath).size, stBefore.size);
        assert.equal(fs.statSync(yypFilePath).mtimeMs, yypBefore.mtimeMs);

        assert.equal(
          getCachedGameMakerWasmDir({
            classId: gmClassId,
            studentId: yypRealId,
            studentRootDir: yypStuDir,
            relPath: yypRelPath,
          }),
          null,
          "[SD-01b] Sau khi sửa Step_0.gml, bản build Igor.exe thật trước đó phải bị hủy cache"
        );

        const yypBuild3 = await buildOrGetGameMakerLocalWasm({
          classId: gmClassId,
          studentId: yypRealId,
          studentRootDir: yypStuDir,
          relPath: yypRelPath,
          timeoutMs: 120_000,
        });
        createdTempArtifactDirs.push(yypBuild3.wasmDir);
        assert.equal(yypBuild3.reusedCache, false, "[SD-01b] Phải biên dịch lại bản WASM mới");
        assert.notEqual(
          yypBuild3.wasmDir,
          yypBuild1.wasmDir,
          "[SD-01b] Cache key mới phải khác cache key cũ sau khi sửa Step_0.gml"
        );
        const readyMeta3 = JSON.parse(
          fs.readFileSync(path.join(yypBuild3.wasmDir, ".ready.json"), "utf8")
        ) as { sourceFingerprint?: string };
        assert.equal(
          readyMeta3.sourceFingerprint,
          computeGameMakerSourceFingerprint(yypFilePath).fingerprint,
          "[SD-01b] .ready.json phải lưu đúng sourceFingerprint mới"
        );
      }

      console.log("   ✅ [SD-01b] PASSED!");
    }

    // =========================================================================
    // [SD-02] Python Multi-Mode Classification, Import Scanner & Strict Allowlist
    // =========================================================================
    console.log("\n[SD-02] Kiểm tra phân loại Python 4 chế độ, quét import, allowlist & /api/demo-day/preflight...");

    assert.equal(classifyPythonFile(fPyGui, "PTA"), "PYTHON");
    assert.equal(classifyPythonFile(fPyConsole, "PTA"), "PYTHON_CONSOLE");
    assert.equal(classifyPythonFile(fPyStreamlit, "CSI"), "PYTHON_STREAMLIT");
    assert.equal(classifyPythonFile(fPyFastApi, "CSI"), "PYTHON_WEB");
    assert.equal(classifyPythonFile(fPyFlask, "CSI"), "PYTHON_WEB");

    // Temporarily isolate venv dir to a non-existent folder for deterministic missing-package + allowlist checks
    const prevVenvOverride = process.env.MINDX_DEMO_PYTHON_VENV_DIR;
    const isolatedMissingVenv = path.join(tmpRoot, "never-created-demo-venv");
    process.env.MINDX_DEMO_PYTHON_VENV_DIR = isolatedMissingVenv;
    resetDemoPythonCacheForTests();

    try {
      const pyDigestBefore = computeStudentFolderContentDigest(pyStu1Dir).digest;
      const pyEntriesBefore = fs.readdirSync(pyStu1Dir).sort();

      const scanRes = scanStudentPythonImports(pyStu1Dir);
      const pyEntriesAfter = fs.readdirSync(pyStu1Dir).sort();
      const pyDigestAfter = computeStudentFolderContentDigest(pyStu1Dir).digest;

      assert.deepEqual(
        pyEntriesAfter,
        pyEntriesBefore,
        "[SD-02] scanStudentPythonImports tuyệt đối không được tạo __pycache__ trong thư mục học sinh"
      );
      assert.equal(
        pyDigestAfter,
        pyDigestBefore,
        "[SD-02] SHA-256 thư mục học sinh Python phải bất biến 100%"
      );
      assert.ok(scanRes.requiredImports.includes("cv2"), "[SD-02] Phải phát hiện import cv2");
      assert.ok(
        scanRes.requiredImports.includes("unknown_demo_pkg_999"),
        "[SD-02] Phải phát hiện unknown_demo_pkg_999"
      );
      assert.ok(
        !scanRes.requiredImports.includes("local_helper") &&
          !scanRes.requiredImports.includes("local_pkg") &&
          !scanRes.requiredImports.includes("decoy_venv_pkg"),
        "[SD-02] Phải bỏ qua module nội bộ & .venv"
      );
      assert.ok(
        scanRes.missingAllowlistedPackages.includes("opencv-python"),
        `[SD-02] Phải ánh xạ cv2 -> opencv-python trong missingAllowlistedPackages (${JSON.stringify(
          scanRes.missingAllowlistedPackages
        )})`
      );
      assert.ok(
        scanRes.unrecognizedImports.includes("unknown_demo_pkg_999"),
        "[SD-02] Phải đưa gói lạ vào unrecognizedImports"
      );
      assert.ok(
        scanRes.syntaxErrors.some((e) => e.includes("broken_syntax.py")),
        `[SD-02] Phải bắt lỗi cú pháp broken_syntax.py (${JSON.stringify(scanRes.syntaxErrors)})`
      );

      // Strict allowlist rejection without spawning pip or creating venv
      const rejectInstall = await installAllowedDemoPythonPackages([
        "evil-nonexistent-pkg-xyz",
        "../../bad",
      ]);
      assert.equal(rejectInstall.ok, false);
      assert.equal(rejectInstall.installed.length, 0);
      assert.equal(rejectInstall.rejected.length, 2);
      assert.equal(
        fs.existsSync(isolatedMissingVenv),
        false,
        "[SD-02] Không được tạo venv hay chạy pip khi toàn bộ gói bị từ chối"
      );
    } finally {
      if (prevVenvOverride === undefined) {
        delete process.env.MINDX_DEMO_PYTHON_VENV_DIR;
      } else {
        process.env.MINDX_DEMO_PYTHON_VENV_DIR = prevVenvOverride;
      }
      resetDemoPythonCacheForTests();
    }

    // POST /api/demo-day/preflight guards & CHECK_CLASS schema
    const pf403 = await preflightPOST(
      new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
          Host: "127.0.0.1:3000",
        },
        body: JSON.stringify({ action: "CHECK_CLASS", classId: pyClassId }),
      })
    );
    assert.equal(pf403.status, 403, "[SD-02] Preflight phải chặn cross-site Origin với 403");

    const pf400Json = await preflightPOST(
      new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
        method: "POST",
        headers: localHeaders,
        body: "[]",
      })
    );
    assert.equal(pf400Json.status, 400, "[SD-02] Preflight phải chặn JSON array với 400");

    const pf400Deps = await preflightPOST(
      new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ action: "INSTALL_PYTHON_DEPS", classId: pyClassId, packages: [] }),
      })
    );
    assert.equal(pf400Deps.status, 400, "[SD-02] INSTALL_PYTHON_DEPS rỗng phải trả 400");

    const pfCheckRes = await preflightPOST(
      new Request("http://127.0.0.1:3000/api/demo-day/preflight", {
        method: "POST",
        headers: localHeaders,
        body: JSON.stringify({ action: "CHECK_CLASS", classId: pyClassId }),
      })
    );
    assert.equal(pfCheckRes.status, 200, "[SD-02] CHECK_CLASS phải trả 200");
    const pfCheckJson = await pfCheckRes.json();
    assert.equal(pfCheckJson.success, true);
    assert.equal(typeof pfCheckJson.env?.gmInstalled, "boolean");
    assert.equal(typeof pfCheckJson.env?.pythonVenvExists, "boolean");
    assert.ok(
      ["libreoffice", "powerpoint", "builtin"].includes(pfCheckJson.env?.officeSlideEngine),
      `[SD-02] officeSlideEngine không hợp lệ: ${pfCheckJson.env?.officeSlideEngine}`
    );
    assert.ok(Array.isArray(pfCheckJson.missingAllowlistedPackages));
    assert.ok(Array.isArray(pfCheckJson.students) && pfCheckJson.students.length === 2);
    const stuPy1Report = pfCheckJson.students.find(
      (s: { studentId: string }) => s.studentId === "STU_PY_01"
    );
    assert.ok(stuPy1Report && stuPy1Report.syntaxErrorsCount >= 1);

    console.log("   ✅ [SD-02] PASSED!");

    // =========================================================================
    // [SD-03] Zip Stager Security, PPTX Browser Parser, PDF Inline & Robotics Gallery
    // =========================================================================
    console.log("\n[SD-03] Kiểm tra Zip Stager, PPTX Parser, Google Slides URL, PDF inline, .sb3 CORS & Robotics...");

    // 3a. Zip Slip attack rejection
    const zipTestDir = path.join(tmpRoot, "ZipSecurityStudent");
    fs.mkdirSync(zipTestDir, { recursive: true });
    const slipZipPath = path.join(zipTestDir, "evil_slip.zip");
    fs.writeFileSync(
      slipZipPath,
      buildRawZipArchive([
        { name: "../escape.txt", data: Buffer.from("PWNED", "utf8") },
        { name: "index.html", data: Buffer.from("<h1>hi</h1>", "utf8") },
      ])
    );
    assert.throws(
      () =>
        stageZipArchiveToTemp({
          classId: "VT-JSB99",
          studentId: "STU_ZIP_SLIP",
          studentRootDir: zipTestDir,
          relPath: "evil_slip.zip",
        }),
      /thoát|không hợp lệ|Zip Slip|\.\./i,
      "[SD-03] stageZipArchiveToTemp phải chặn Zip Slip '../escape.txt'"
    );
    assert.equal(
      fs.existsSync(path.join(os.tmpdir(), "mindx-demo-zip-stage", "escape.txt")),
      false
    );

    // 3b. Valid Zip extraction skipping .env & __MACOSX + cache reuse
    const validZipPath = path.join(zipTestDir, "web_project.zip");
    const vZip = new AdmZip();
    vZip.addFile("index.html", Buffer.from("<!doctype html><h1>Zip Web</h1>", "utf8"));
    vZip.addFile("app.py", Buffer.from("print('zip py')\n", "utf8"));
    vZip.addFile("__MACOSX/._index.html", Buffer.from("apple-junk", "utf8"));
    vZip.addFile(".env", Buffer.from("GEMINI_API_KEY=SECRET_LEAK\n", "utf8"));
    vZip.writeZip(validZipPath);

    const staged1 = stageZipArchiveToTemp({
      classId: "VT-JSB99",
      studentId: "STU_ZIP_OK",
      studentRootDir: zipTestDir,
      relPath: "web_project.zip",
    });
    createdTempArtifactDirs.push(staged1.stagedDir);
    assert.equal(staged1.reusedCache, false);
    assert.ok(fs.existsSync(path.join(staged1.stagedDir, "index.html")));
    assert.ok(fs.existsSync(path.join(staged1.stagedDir, "app.py")));
    assert.equal(
      fs.existsSync(path.join(staged1.stagedDir, ".env")),
      false,
      "[SD-03] Phải bỏ qua .env nhạy cảm khi giải nén zip"
    );
    assert.equal(
      fs.existsSync(path.join(staged1.stagedDir, "__MACOSX")),
      false,
      "[SD-03] Phải bỏ qua thư mục rác __MACOSX"
    );

    const staged2 = stageZipArchiveToTemp({
      classId: "VT-JSB99",
      studentId: "STU_ZIP_OK",
      studentRootDir: zipTestDir,
      relPath: "web_project.zip",
    });
    assert.equal(staged2.reusedCache, true);
    assert.equal(staged2.stagedDir, staged1.stagedDir);

    // 3c. PPTX Browser Viewer Parser
    const pptxPayload = parsePptxForBrowserViewer(gmStu1PptxPath);
    assert.equal(pptxPayload.slideCount, 2);
    assert.equal(pptxPayload.truncated, false);
    assert.equal(pptxPayload.slides.length, 2);
    assert.ok(pptxPayload.slides[0].title.includes("Giới Thiệu Game Không Gian"));
    assert.ok(
      pptxPayload.slides[0].bullets.some((b) =>
        b.includes("Âm thanh & bảng điểm thời gian thực")
      ),
      `[SD-03] Phải unescape thực thể XML &amp; (${JSON.stringify(pptxPayload.slides[0].bullets)})`
    );
    assert.equal(pptxPayload.slides[0].images.length, 1);
    assert.ok(
      pptxPayload.slides[0].images[0].dataUrl.startsWith("data:image/png;base64,"),
      "[SD-03] Ảnh PNG nhúng trong slide1 phải được xuất dạng data URL base64"
    );
    assert.ok(pptxPayload.slides[1].title.includes("Hướng Phát Triển Tiếp Theo"));

    // 3d. normalizeOnlineSlidePresentationUrl
    assert.equal(
      normalizeOnlineSlidePresentationUrl(
        "https://docs.google.com/presentation/d/abc123XYZ/edit?usp=sharing#slide=id.p"
      ),
      "https://docs.google.com/presentation/d/abc123XYZ/present"
    );
    assert.equal(
      normalizeOnlineSlidePresentationUrl("https://www.canva.com/design/DAKHOI/view"),
      "https://www.canva.com/design/DAKHOI/view"
    );

    // 3e. Preview server PDF inline & narrow .sb3 CORS (and NO TurboWarp CORS on .html)
    const pdfUrl = await ensureLocalSlidePdfPreviewUrl(pyStu2PdfPath);
    const pdfRes = await fetch(pdfUrl);
    assert.equal(pdfRes.status, 200);
    assert.ok(pdfRes.headers.get("content-type")?.includes("application/pdf"));
    assert.ok(pdfRes.headers.get("content-disposition")?.includes("inline"));

    const sb3Url = await ensureStudentFilePreviewUrl(pyStu2Dir, "cat_game.sb3");
    const sb3OptRes = await fetch(sb3Url, { method: "OPTIONS" });
    assert.ok(sb3OptRes.status === 204 || sb3OptRes.status === 200);
    assert.equal(sb3OptRes.headers.get("access-control-allow-origin"), "https://turbowarp.org");
    assert.equal(sb3OptRes.headers.get("access-control-allow-private-network"), "true");

    const sb3GetRes = await fetch(sb3Url);
    assert.equal(sb3GetRes.status, 200);
    assert.equal(sb3GetRes.headers.get("access-control-allow-origin"), "https://turbowarp.org");
    assert.equal(sb3GetRes.headers.get("access-control-allow-private-network"), "true");

    const htmlUrl = await ensureStudentWebPreviewUrl(pyStu2Dir, "page.html");
    const htmlRes = await fetch(htmlUrl);
    assert.equal(htmlRes.status, 200);
    assert.equal(
      htmlRes.headers.get("access-control-allow-origin"),
      null,
      "[SD-03] Tệp .html tuyệt đối không được phát header CORS của TurboWarp"
    );

    // 3f. Robotics Gallery inspection
    const robState = await inspectClassDemoDayState(robClassId);
    const robStu1 = robState.students.find((s) => s.studentId === "STU_ROB_01");
    assert.ok(robStu1);
    assert.equal(robStu1.product.kind, "ROBOTICS_GALLERY");
    assert.equal(robStu1.galleryImages?.length, 3);

    // Seed deterministic initial order for [SD-04] E2E (listStudents() sorts alphabetically by fullName)
    demoDayRepo.upsert({
      classId: gmClassId,
      order: ["STU_GM_01", "STU_GM_02", "STU_GM_03"],
      currentStudentId: "STU_GM_01",
      completedStudentIds: [],
    });
    demoDayRepo.upsert({
      classId: robClassId,
      order: ["STU_ROB_01", "STU_ROB_02"],
      currentStudentId: "STU_ROB_01",
      completedStudentIds: [],
    });

    await closeDemoWebPreviewServer();
    stopActiveDemoProcesses();
    closeDb();

    console.log("   ✅ [SD-03] PASSED!");

    // =========================================================================
    // [SD-04] Live Next.js (127.0.0.1:3097 --webpack) Playwright E2E
    // =========================================================================
    console.log("\n[SD-04] Khởi chạy Next.js :3097 --webpack & kiểm thử Playwright E2E (Light & Dark)...");

    if (fs.existsSync(e2eDistAbs) || fs.existsSync(e2eTsconfigAbs)) {
      throw new Error(`Thư mục tạm E2E đã tồn tại ngoài ý muốn: ${e2eDistAbs}`);
    }
    fs.mkdirSync(e2eDistAbs, { recursive: true });
    createdE2eDist = true;

    const rootTsconfig = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "tsconfig.json"), "utf8")
    );
    rootTsconfig.compilerOptions = {
      ...(rootTsconfig.compilerOptions || {}),
      paths: { "@/*": ["../src/*"] },
    };
    fs.writeFileSync(e2eTsconfigAbs, JSON.stringify(rootTsconfig, null, 2), "utf8");
    createdE2eTsconfig = true;

    const baseUrl = `http://127.0.0.1:${testPort}`;
    nextServer = spawn(
      process.execPath,
      [
        "./node_modules/next/dist/bin/next",
        "dev",
        "--webpack",
        "-H",
        "127.0.0.1",
        "-p",
        String(testPort),
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          MINDX_NEXT_DIST_DIR: e2eDistRel,
          MINDX_NEXT_TSCONFIG_PATH: e2eTsconfigRel,
          ALLOWED_LOCAL_DIRS: tmpRoot,
          MINDX_ALLOWED_EXTRA_PATHS: tmpRoot,
          MINDX_DB_PATH: tmpDbPath,
          MINDX_CONFIG_DIR: tmpConfigDir,
          MINDX_RUNNING_CLASSES_PATH: tmpRunningClassesPath,
          MINDX_DEMO_LAUNCH_DRY_RUN: "1",
          MINDX_DEMO_ALLOW_PYTHON_IN_DRY_RUN: "1",
          NEXT_TELEMETRY_DISABLED: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    nextServer.stdout?.on("data", (d) => serverLogs.push(String(d)));
    nextServer.stderr?.on("data", (d) => serverLogs.push(String(d)));

    await waitForHttpReady(`${baseUrl}/api/demo-day/state?classId=${gmClassId}`, 90_000);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      (globalThis as unknown as { __name?: <T>(x: T) => T }).__name =
        (globalThis as unknown as { __name?: <T>(x: T) => T }).__name || ((x) => x);
      const applyFastSpin = () => {
        if (document.documentElement) {
          document.documentElement.dataset.demoFastSpin = "1";
        }
      };
      applyFastSpin();
      document.addEventListener("DOMContentLoaded", applyFastSpin, { once: true });
    });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // 4a. GameMaker Stage (GX.games Primary + Chạy từ máy Local Fallback + Zero Path Leaks)
    await page.goto(`${baseUrl}/demo-day?classId=${gmClassId}`, {
      waitUntil: "load",
      timeout: 60_000,
    });
    await page.waitForSelector(`[data-testid="dd-stage-student-name"]`, { timeout: 60_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector(`[data-testid="dd-stage-student-name"]`)
          ?.textContent?.includes("Nguyễn Minh Khôi")
    );

    const gmStageInfo = await page.evaluate(() => {
      const txt = document.body.innerText;
      const primaryBtn = document.querySelector(`[data-testid="dd-run-product-btn"]`)?.textContent?.trim() || "";
      const localBtn = document.querySelector(`[data-testid="dd-run-local-btn"]`)?.textContent?.trim() || "";
      return {
        primaryBtn,
        localBtn,
        hasPathLeak: /[A-Z]:\\|\.yyz|\.pptx|MINDX_SPCK_FINAL|mindx-sd-v3915/i.test(txt),
      };
    });
    assert.ok(
      /GX\.games/i.test(gmStageInfo.primaryBtn),
      `[SD-04] Nút chính GameMaker phải hiển thị GX.games (got: "${gmStageInfo.primaryBtn}")`
    );
    assert.ok(
      gmStageInfo.localBtn.includes("Chạy từ máy"),
      `[SD-04] Nút phụ phải hiển thị 'Chạy từ máy' (got: "${gmStageInfo.localBtn}")`
    );
    assert.equal(
      gmStageInfo.hasPathLeak,
      false,
      "[SD-04] Sân khấu tuyệt đối không được lộ đường dẫn ổ cứng hay đuôi .yyz/.pptx"
    );

    // Responsive viewports: TopNavbar 1 line <= 60px & 0px overflow
    for (const vp of [
      { width: 1280, height: 800, label: "1280x800" },
      { width: 1366, height: 768, label: "1366x768" },
      { width: 1440, height: 900, label: "1440x900" },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await assertNavbarAndOverflow(page, vp.label);
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    // Light & Dark WCAG AA on GameMaker Stage
    await assertWcagContrast(page, "GM Stage Light");
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await sleep(200);
    await assertWcagContrast(page, "GM Stage Dark");
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
    await sleep(200);

    // 4b. Stage countdown timer removed for cleaner UI — turn badge remains visible
    await page.waitForSelector(`[data-testid="dd-stage-turn-badge"]`);
    assert.equal(
      await page.locator(`[data-testid="dd-stage-timer-btn"]`).count(),
      0,
      "dd-stage-timer-btn must be removed from DemoStageView"
    );
    assert.equal(
      await page.locator(`[data-testid="dd-stage-timer-preset-btn"]`).count(),
      0,
      "dd-stage-timer-preset-btn must be removed from DemoStageView"
    );

    // 4c. Built-in PPTX Viewer Modal (live server GET_PPTX_SLIDES parsing without spawning desktop PowerPoint)
    await page.route("**/api/demo-day/launch", async (route) => {
      const req = route.request();
      let postData: { action?: string; classId?: string; studentId?: string } | null = null;
      try {
        postData = req.postDataJSON();
      } catch {
        postData = null;
      }
      if (postData?.action === "OPEN_SLIDE" && postData.studentId === "STU_GM_01") {
        const realPptxRes = await fetch(`${baseUrl}/api/demo-day/launch`, {
          method: "POST",
          headers: localHeaders,
          body: JSON.stringify({
            action: "GET_PPTX_SLIDES",
            classId: gmClassId,
            studentId: "STU_GM_01",
          }),
        });
        const realPptxJson = await realPptxRes.json();
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            success: true,
            useBuiltinPptxViewer: true,
            payload: realPptxJson.payload,
            message: "✓ Đã mở Slide tích hợp",
            activeProcessCount: 0,
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.click(`[data-testid="dd-open-slide-btn"]`);
    await page.waitForSelector(`[data-testid="dd-pptx-modal"]`, { timeout: 15_000 });
    await assertWcagContrast(page, "PPTX Modal Light");

    const pptxText1 = await page.textContent(`[data-testid="dd-pptx-modal"]`);
    assert.ok(pptxText1?.includes("Giới Thiệu Game Không Gian"));
    assert.ok(
      !pptxText1?.includes(".pptx"),
      "[SD-04] Tiêu đề DemoPptxViewerModal không được lộ đuôi tệp .pptx"
    );
    const pptxCounter1 = await page.textContent(`[data-testid="dd-pptx-counter"]`);
    assert.ok(pptxCounter1?.includes("1 / 2"), `[SD-04] Counter slide 1 (got: ${pptxCounter1})`);

    await page.click(`[data-testid="dd-pptx-next-btn"]`);
    await page.waitForFunction(() =>
      document.querySelector(`[data-testid="dd-pptx-counter"]`)?.textContent?.includes("2 / 2")
    );
    const pptxText2 = await page.textContent(`[data-testid="dd-pptx-modal"]`);
    assert.ok(pptxText2?.includes("Hướng Phát Triển Tiếp Theo"));

    await page.click(`[data-testid="dd-pptx-prev-btn"]`);
    await page.waitForFunction(() =>
      document.querySelector(`[data-testid="dd-pptx-counter"]`)?.textContent?.includes("1 / 2")
    );
    await page.click(`[data-testid="dd-pptx-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-pptx-modal"]`, { state: "detached" });
    await page.unroute("**/api/demo-day/launch");

    // 4d. Spinning Wheel Modal -> Spin -> Winner -> Finish Rest -> Apply -> SQLite & Queue persistence
    await page.click(`[data-testid="dd-wheel-btn"]`);
    await page.waitForSelector(`[data-testid="dd-wheel-spin-btn"]`, { timeout: 15_000 });
    await assertWcagContrast(page, "Spinning Wheel Light");

    await page.click(`[data-testid="dd-wheel-spin-btn"]`);
    await page.waitForSelector(`[data-testid="dd-wheel-winner-card"]`, { timeout: 10_000 });
    await assertWcagContrast(page, "Spinning Wheel Winner Light");

    await page.click(`[data-testid="dd-wheel-finish-rest-btn"]`);
    await page.click(`[data-testid="dd-wheel-apply-btn"]`);
    await page.waitForSelector(`[data-testid="dd-wheel-modal"]`, { state: "detached", timeout: 15_000 });

    const persistedStateRes = await fetch(`${baseUrl}/api/demo-day/state?classId=${gmClassId}`);
    const persistedState = await persistedStateRes.json();
    assert.equal(persistedState.success, true);
    assert.equal(persistedState.data.order.length, 3);

    const queueOrderInDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll(`[data-testid^="dd-queue-item-"]`)).map((el) =>
        (el.getAttribute("data-testid") || "").replace("dd-queue-item-", "")
      )
    );
    assert.deepEqual(
      queueOrderInDom,
      persistedState.data.order,
      "[SD-04] Thứ tự hàng đợi Sân khấu phải khớp 100% thứ tự đã lưu từ Vòng xoay trong SQLite"
    );

    // Check Wheel Modal contrast in Dark theme too
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await sleep(150);
    await page.click(`[data-testid="dd-wheel-btn"]`);
    await page.waitForSelector(`[data-testid="dd-wheel-spin-btn"]`);
    await assertWcagContrast(page, "Spinning Wheel Dark");
    await page.click(`[data-testid="dd-wheel-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-wheel-modal"]`, { state: "detached" });
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
    await sleep(150);

    // 4e. Prep Tab & Wave 2 1-click `⚡ Chuẩn bị lớp` (`dd-preflight-check-btn`, Option 2B)
    await page.click(`[data-testid="dd-tab-prep"]`);
    await page.waitForSelector(`[data-testid="dd-preflight-check-btn"]`, { timeout: 15_000 });
    assert.equal(
      await page.locator(`[data-testid="dd-preflight-prep-btn"]`).count(),
      0,
      "[SD-04 Wave 2] Nút thừa dd-preflight-prep-btn phải đã được gộp vào ⚡ Chuẩn bị lớp"
    );
    assert.equal(
      await page.locator(`[data-testid="dd-prep-gm-btn"]`).count(),
      0,
      "[SD-04 Wave 2] Nút thừa dd-prep-gm-btn phải đã được gộp vào ⚡ Chuẩn bị lớp"
    );
    const prepBtnLabel = (
      await page.textContent(`[data-testid="dd-preflight-check-btn"]`)
    )?.trim();
    assert.ok(
      prepBtnLabel?.includes("⚡ Chuẩn bị lớp"),
      `[SD-04 Wave 2] Nút chính phải hiển thị '⚡ Chuẩn bị lớp' (got: ${prepBtnLabel})`
    );

    const prepActionTrace: string[] = [];
    const onReqTrace = (req: import("playwright").Request) => {
      if (req.method() !== "POST") return;
      const u = req.url();
      if (!u.includes("/api/demo-day/preflight") && !u.includes("/api/demo-day/launch")) return;
      try {
        const parsed = JSON.parse(req.postData() || "{}");
        if (parsed?.action) prepActionTrace.push(String(parsed.action));
      } catch {}
    };
    page.on("request", onReqTrace);
    try {
      await page.click(`[data-testid="dd-preflight-check-btn"]`);
      await page.waitForSelector(`[data-testid="dd-preflight-details"][open]`, { timeout: 25_000 });
      await page.waitForFunction(
        () => {
          const btn = document.querySelector(`[data-testid="dd-preflight-check-btn"]`) as HTMLButtonElement | null;
          return Boolean(btn && !btn.disabled && btn.textContent?.includes("⚡ Chuẩn bị lớp"));
        },
        undefined,
        { timeout: 45_000 }
      );
    } finally {
      page.off("request", onReqTrace);
    }

    assert.deepEqual(
      prepActionTrace,
      ["CHECK_CLASS", "PREP_CLASS_ALL", "PREP_GAMEMAKER_CLASS", "CHECK_CLASS"],
      `[SD-04 Wave 2] 1-click Chuẩn bị lớp GM phải chạy đúng chuỗi CHECK -> PREP_ALL -> PREP_GM -> CHECK (got: ${JSON.stringify(prepActionTrace)})`
    );
    assert.equal(
      prepActionTrace.includes("INSTALL_PYTHON_DEPS"),
      false,
      "[SD-04 Wave 2 Option 2B] Tuyệt đối không được tự chạy INSTALL_PYTHON_DEPS"
    );

    await assertWcagContrast(page, "Prep Preflight Light");
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await sleep(150);
    await assertWcagContrast(page, "Prep Preflight Dark");
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
    await sleep(150);

    // 4f. Robotics Gallery Modal (`DemoRoboticsGalleryModal`)
    await page.goto(`${baseUrl}/demo-day?classId=${robClassId}`, {
      waitUntil: "load",
      timeout: 60_000,
    });
    await page.waitForSelector(`[data-testid="dd-stage-student-name"]`, { timeout: 60_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector(`[data-testid="dd-stage-student-name"]`)
          ?.textContent?.includes("Vũ Hải Đăng")
    );

    await page.click(`[data-testid="dd-run-product-btn"]`);
    await page.waitForSelector(`[data-testid="dd-gallery-modal"]`, { timeout: 15_000 });
    await assertWcagContrast(page, "Robotics Gallery Light");

    const galCounter1 = await page.textContent(`[data-testid="dd-gallery-counter"]`);
    assert.ok(galCounter1?.includes("1 / 3"), `[SD-04] Gallery counter 1 (got: ${galCounter1})`);

    await page.click(`[data-testid="dd-gallery-next-btn"]`);
    await page.waitForFunction(() =>
      document.querySelector(`[data-testid="dd-gallery-counter"]`)?.textContent?.includes("2 / 3")
    );
    await page.click(`[data-testid="dd-gallery-prev-btn"]`);
    await page.waitForFunction(() =>
      document.querySelector(`[data-testid="dd-gallery-counter"]`)?.textContent?.includes("1 / 3")
    );
    await page.click(`[data-testid="dd-gallery-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-gallery-modal"]`, { state: "detached" });

    // Robotics Gallery in Dark theme
    await page.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
    await sleep(150);
    await page.click(`[data-testid="dd-run-product-btn"]`);
    await page.waitForSelector(`[data-testid="dd-gallery-modal"]`);
    await assertWcagContrast(page, "Robotics Gallery Dark");
    await page.click(`[data-testid="dd-gallery-close-btn"]`);
    await page.waitForSelector(`[data-testid="dd-gallery-modal"]`, { state: "detached" });

    assert.deepEqual(consoleErrors, [], `[SD-04] Console errors: ${consoleErrors.join(" | ")}`);
    assert.deepEqual(pageErrors, [], `[SD-04] Page errors: ${pageErrors.join(" | ")}`);

    // 4g. Wave 2 Stop Bot HTTP 409 abort mid-chain on isolated probe page (keeps main page 0 consoleErrors strict)
    const stopProbePage = await context.newPage();
    const stopProbePageErrors: string[] = [];
    stopProbePage.on("pageerror", (err) => stopProbePageErrors.push(err.message));
    const stopTrace: string[] = [];
    try {
      await stopProbePage.goto(`${baseUrl}/demo-day?classId=${gmClassId}`, {
        waitUntil: "load",
        timeout: 60_000,
      });
      await stopProbePage.waitForSelector(`[data-testid="dd-tab-prep"]`, { timeout: 30_000 });
      await stopProbePage.click(`[data-testid="dd-tab-prep"]`);
      await stopProbePage.waitForSelector(`[data-testid="dd-preflight-check-btn"]`, {
        timeout: 15_000,
      });
      await stopProbePage.route("**/api/demo-day/preflight", async (route) => {
        const req = route.request();
        let parsed: any = {};
        try {
          parsed = JSON.parse(req.postData() || "{}");
        } catch {}
        if (parsed?.action) stopTrace.push(String(parsed.action));
        if (parsed?.action === "PREP_CLASS_ALL") {
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              success: false,
              aborted: true,
              error: "Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
              message: "⚠️ Đã dừng chuẩn bị lớp theo lệnh Dừng khẩn cấp (Stop Bot).",
            }),
          });
          return;
        }
        await route.continue();
      });
      await stopProbePage.route("**/api/demo-day/launch", async (route) => {
        const req = route.request();
        try {
          const parsed = JSON.parse(req.postData() || "{}");
          if (parsed?.action) stopTrace.push(String(parsed.action));
        } catch {}
        await route.continue();
      });

      await stopProbePage.click(`[data-testid="dd-preflight-check-btn"]`);
      await stopProbePage.waitForSelector(`[data-testid="dd-error-banner"]`, { timeout: 15_000 });
      await stopProbePage.waitForFunction(() => {
        const btn = document.querySelector(`[data-testid="dd-preflight-check-btn"]`) as HTMLButtonElement | null;
        return Boolean(btn && !btn.disabled && btn.textContent?.includes("⚡ Chuẩn bị lớp"));
      });
      assert.deepEqual(
        stopTrace,
        ["CHECK_CLASS", "PREP_CLASS_ALL"],
        `[SD-04 Wave 2] Stop Bot HTTP 409 ở PREP_CLASS_ALL phải dừng chuỗi ngay (0 gọi PREP_GM / re-CHECK, got: ${JSON.stringify(stopTrace)})`
      );
      assert.equal(
        await stopProbePage.locator(`[data-testid="dd-preflight-details"][open]`).count(),
        1,
        "[SD-04 Wave 2] Dừng giữa chừng vẫn phải giữ nguyên bảng kết quả kiểm tra vừa có"
      );
      assert.deepEqual(
        stopProbePageErrors,
        [],
        `[SD-04 Wave 2] Stop probe page errors: ${stopProbePageErrors.join(" | ")}`
      );
    } finally {
      await stopProbePage.close().catch(() => {});
    }

    // 4h. Wave 2b #09: Step 4 CHECK_CLASS failure must NEVER show green stale success pill;
    //     tests HTTP 502 HTML, HTTP 200 {}, HTTP 500 with error, network rejection, and valid recovery via dd-recheck-only-btn
    const recheckProbePage = await context.newPage();
    const recheckProbePageErrors: string[] = [];
    recheckProbePage.on("pageerror", (err) => recheckProbePageErrors.push(err.message));
    try {
      await recheckProbePage.goto(`${baseUrl}/demo-day?classId=${gmClassId}`, {
        waitUntil: "load",
        timeout: 60_000,
      });
      await recheckProbePage.waitForSelector(`[data-testid="dd-tab-prep"]`, { timeout: 30_000 });
      await recheckProbePage.click(`[data-testid="dd-tab-prep"]`);
      await recheckProbePage.waitForSelector(`[data-testid="dd-preflight-check-btn"]`, {
        timeout: 15_000,
      });

      const step4FailModes: Array<{
        name: string;
        expectBannerSubstr?: string;
        fulfill: (route: import("playwright").Route) => Promise<void>;
      }> = [
        {
          name: "HTTP 502 HTML",
          expectBannerSubstr: "502",
          fulfill: async (route) => {
            await route.fulfill({
              status: 502,
              contentType: "text/html",
              body: "<html><body>502 Bad Gateway</body></html>",
            });
          },
        },
        {
          name: "HTTP 200 empty object {}",
          expectBannerSubstr: "kết quả cũ",
          fulfill: async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: "{}",
            });
          },
        },
        {
          name: "HTTP 500 with error field",
          expectBannerSubstr: "Mô phỏng lỗi 500 Step 4",
          fulfill: async (route) => {
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({ success: false, error: "Mô phỏng lỗi 500 Step 4" }),
            });
          },
        },
        {
          name: "Network failure",
          expectBannerSubstr: "kết quả cũ",
          fulfill: async (route) => {
            await route.abort("failed");
          },
        },
        {
          name: "Wave 2c F2a: HTTP 200 students:[] on active class",
          expectBannerSubstr: "kết quả cũ",
          fulfill: async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                success: true,
                message: "✓ Đã kiểm tra lớp: 0/0 học viên sẵn sàng Demo",
                env: { gmInstalled: false, pythonVenvExists: false, officeSlideEngine: "builtin" },
                missingAllowlistedPackages: [],
                students: [],
              }),
            });
          },
        },
        {
          name: 'Wave 2c F2b: HTTP 200 string ready:"false"',
          expectBannerSubstr: "kết quả cũ",
          fulfill: async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                success: true,
                message: "Fake ready string",
                env: { gmInstalled: false, pythonVenvExists: false, officeSlideEngine: "builtin" },
                missingAllowlistedPackages: [],
                students: [
                  {
                    studentId: "STU_GI_01",
                    fullName: "Nguyễn Minh Khôi",
                    hasSlide: true,
                    hasProduct: true,
                    hasLocalWasmCache: false,
                    needsZipUnpack: false,
                    missingPackages: [],
                    syntaxErrorsCount: 0,
                    ready: "false",
                  },
                ],
              }),
            });
          },
        },
        {
          name: "Wave 2c F2c: HTTP 200 row missing missingPackages",
          expectBannerSubstr: "kết quả cũ",
          fulfill: async (route) => {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                success: true,
                message: "Malformed row without missingPackages",
                env: { gmInstalled: false, pythonVenvExists: false, officeSlideEngine: "builtin" },
                missingAllowlistedPackages: [],
                students: [
                  {
                    studentId: "STU_GI_01",
                    fullName: "Nguyễn Minh Khôi",
                    hasSlide: true,
                    hasProduct: true,
                    hasLocalWasmCache: false,
                    needsZipUnpack: false,
                    syntaxErrorsCount: 0,
                    ready: true,
                  },
                ],
              }),
            });
          },
        },
      ];

      let activeFailMode: (typeof step4FailModes)[number] | null = null;
      let failStep1With502 = false;
      let checkCountInRun = 0;

      await recheckProbePage.route("**/api/demo-day/preflight", async (route) => {
        const req = route.request();
        let parsed: any = {};
        try {
          parsed = JSON.parse(req.postData() || "{}");
        } catch {}
        if (parsed?.action === "CHECK_CLASS") {
          checkCountInRun += 1;
          if (failStep1With502 && checkCountInRun === 1) {
            await route.fulfill({
              status: 502,
              contentType: "text/html",
              body: "<html><body>502 Consecutive Step 1 Error</body></html>",
            });
            return;
          }
          if (activeFailMode && checkCountInRun === 2) {
            await activeFailMode.fulfill(route);
            return;
          }
        }
        await route.continue();
      });

      for (let i = 0; i < step4FailModes.length; i++) {
        const modeCase = step4FailModes[i];
        activeFailMode = modeCase;
        failStep1With502 = false;
        checkCountInRun = 0;
        await recheckProbePage.click(`[data-testid="dd-preflight-check-btn"]`);
        await recheckProbePage.waitForSelector(`[data-testid="dd-preflight-stale-badge"]`, {
          timeout: 25_000,
        });
        await recheckProbePage.waitForFunction(() => {
          const btn = document.querySelector(
            `[data-testid="dd-preflight-check-btn"]`
          ) as HTMLButtonElement | null;
          return Boolean(btn && !btn.disabled && btn.textContent?.includes("⚡ Chuẩn bị lớp"));
        });

        const staleBadgeTxt = (
          await recheckProbePage.textContent(`[data-testid="dd-preflight-stale-badge"]`)
        )?.trim();
        assert.ok(
          staleBadgeTxt?.includes("Báo cáo cũ"),
          `[Wave 2b #09 ${modeCase.name}] Phải hiện badge báo cáo cũ (got: ${staleBadgeTxt})`
        );
        assert.equal(
          await recheckProbePage.locator(`[data-testid="dd-recheck-only-btn"]`).count(),
          1,
          `[Wave 2b #09 ${modeCase.name}] Phải hiện nút điều kiện dd-recheck-only-btn`
        );
        const errBannerTxt = (
          await recheckProbePage.textContent(`[data-testid="dd-error-banner"]`)
        )?.trim();
        assert.ok(
          errBannerTxt &&
            (!modeCase.expectBannerSubstr || errBannerTxt.includes(modeCase.expectBannerSubstr)),
          `[Wave 2b #09 ${modeCase.name}] Banner lỗi phải giải thích rõ (got: ${errBannerTxt})`
        );
        const pillClass =
          (await recheckProbePage
            .locator(`[data-testid="dd-status-pill"]`)
            .getAttribute("class")) || "";
        assert.equal(
          pillClass.includes("dd-pill-success"),
          false,
          `[Wave 2b #09 ${modeCase.name}] Pill tuyệt đối không được hiện màu xanh success khi Step 4 lỗi (class=${pillClass})`
        );

        if (i === 0) {
          const initialTheme = await recheckProbePage.evaluate(
            () => document.documentElement.getAttribute("data-theme") || "light"
          );
          const otherTheme = initialTheme === "dark" ? "light" : "dark";
          await assertWcagContrast(
            recheckProbePage,
            `Prep Stale Recheck ${initialTheme === "dark" ? "Dark" : "Light"}`
          );
          await recheckProbePage.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
          await recheckProbePage.waitForFunction(
            (expected) => document.documentElement.getAttribute("data-theme") === expected,
            otherTheme
          );
          await sleep(150);
          await assertWcagContrast(
            recheckProbePage,
            `Prep Stale Recheck ${otherTheme === "dark" ? "Dark" : "Light"}`
          );
          await recheckProbePage.click('button.mindx-theme-toggle:not([data-testid="navbar-mobile-menu-toggle"])');
          await recheckProbePage.waitForFunction(
            (expected) => document.documentElement.getAttribute("data-theme") === expected,
            initialTheme
          );
          await sleep(150);

          // Wave 2c F1: Consecutive 502 — stale badge & dd-recheck-only-btn MUST remain visible when retry Step 1 ALSO returns 502!
          activeFailMode = null;
          failStep1With502 = true;
          checkCountInRun = 0;
          await recheckProbePage.click(`[data-testid="dd-preflight-check-btn"]`);
          await recheckProbePage.waitForFunction(() => {
            const btn = document.querySelector(
              `[data-testid="dd-preflight-check-btn"]`
            ) as HTMLButtonElement | null;
            return Boolean(btn && !btn.disabled && btn.textContent?.includes("⚡ Chuẩn bị lớp"));
          });
          assert.equal(
            await recheckProbePage.locator(`[data-testid="dd-preflight-stale-badge"]`).count(),
            1,
            "[Wave 2c F1] Khi bấm Chuẩn bị lớp lại mà Step 1 tiếp tục 502, badge Báo cáo cũ PHẢI giữ nguyên!"
          );
          assert.equal(
            await recheckProbePage.locator(`[data-testid="dd-recheck-only-btn"]`).count(),
            1,
            "[Wave 2c F1] Khi Step 1 tiếp tục 502, nút Kiểm tra lại PHẢI giữ nguyên!"
          );
          const consecPillClass =
            (await recheckProbePage
              .locator(`[data-testid="dd-status-pill"]`)
              .getAttribute("class")) || "";
          assert.equal(consecPillClass.includes("dd-pill-success"), false);
          failStep1With502 = false;
        }
      }

      // Control: clicking dd-recheck-only-btn with valid HTTP 200 clears stale badge & button cleanly
      activeFailMode = null;
      failStep1With502 = false;
      checkCountInRun = 0;
      await recheckProbePage.click(`[data-testid="dd-recheck-only-btn"]`);
      await recheckProbePage.waitForSelector(`[data-testid="dd-preflight-stale-badge"]`, {
        state: "detached",
        timeout: 15_000,
      });
      assert.equal(await recheckProbePage.locator(`[data-testid="dd-recheck-only-btn"]`).count(), 0);
      assert.equal(await recheckProbePage.locator(`[data-testid="dd-error-banner"]`).count(), 0);
      assert.deepEqual(
        recheckProbePageErrors,
        [],
        `[Wave 2b #09] Recheck probe page errors: ${recheckProbePageErrors.join(" | ")}`
      );
    } finally {
      await recheckProbePage.close().catch(() => {});
    }

    console.log("   ✅ [SD-04] PASSED!");
    console.log("\n🎉 TẤT CẢ KIỂM THỬ SHOWDOWN v3.9.15 [SD-01..SD-04] ĐỀU ĐẠT 100%!");
  } catch (err) {
    if (serverLogs.length > 0) {
      console.error("\n--- NEXT DEV SERVER LOGS (LAST 30 LINES) ---");
      console.error(serverLogs.join("").split(/\r?\n/).slice(-30).join("\n"));
    }
    throw err;
  } finally {
    if (browser) await browser.close().catch(() => {});
    killProcessTree(nextServer);
    await closeDemoWebPreviewServer().catch(() => {});
    stopActiveDemoProcesses();
    closeDb();
    try {
      if (origNextEnvDts !== null) {
        fs.writeFileSync(nextEnvPath, origNextEnvDts);
      }
      for (const dir of createdTempArtifactDirs) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      if (createdE2eDist && fs.existsSync(e2eDistAbs) && fs.lstatSync(e2eDistAbs).isDirectory()) {
        fs.rmSync(e2eDistAbs, { recursive: true, force: true });
      }
      if (
        createdE2eTsconfig &&
        fs.existsSync(e2eTsconfigAbs) &&
        fs.lstatSync(e2eTsconfigAbs).isFile()
      ) {
        fs.rmSync(e2eTsconfigAbs, { force: true });
      }
      fs.rmSync(outsideSecretDir, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

main().catch((err) => {
  console.error("❌ KIỂM THỬ SHOWDOWN v3.9.15 THẤT BẠI:", err);
  process.exit(1);
});
