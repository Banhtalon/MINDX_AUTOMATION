/**
 * MINDX AUTOMATION BOT - DEMO DAY PPTX OFFICE DETECTOR, PDF CONVERTER & BROWSER PARSER
 * Detects locally installed Microsoft PowerPoint (`POWERPNT.EXE`) and LibreOffice (`soffice.exe`),
 * optionally converts `.pptx`/`.ppt` to cached PDF via LibreOffice headless into `os.tmpdir()`,
 * and provides a fast zero-dependency browser-viewer parser for `.pptx` slides using `adm-zip`.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import AdmZip from "adm-zip";
import type {
  PptxViewerImage,
  PptxViewerPayload,
  PptxViewerSlide,
} from "./demo-day-helpers";

export const SLIDE_PDF_CACHE_ROOT = path.join(os.tmpdir(), "mindx-demo-slide-cache");

const MAX_PPTX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_PPTX_CONVERT_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_PPTX_SLIDES = 80;
const MAX_PPTX_ARCHIVE_ENTRIES = 5000;
const MAX_PPTX_XML_ENTRY_BYTES = 5 * 1024 * 1024; // 5 MB per XML
const MAX_PPTX_IMAGE_BYTES = 3 * 1024 * 1024; // 3 MB per image
const MAX_PPTX_TOTAL_IMAGES_BYTES = 40 * 1024 * 1024; // 40 MB per presentation
const MAX_IMAGES_PER_SLIDE = 4;
const MAX_SHORT_TITLE_CHARS = 140;

const ALLOWED_PPTX_IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export interface LocalSlideOfficeTools {
  powerPointExe: string | null;
  libreOfficeExe: string | null;
}

const g = globalThis as unknown as {
  __mindxDemoSlideOfficeTools?: LocalSlideOfficeTools;
};

function isExistingRegularFile(filePath: string | null | undefined): string | null {
  const trimmed = String(filePath || "").trim().replace(/^"(.*)"$/, "$1").trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  try {
    const st = fs.statSync(trimmed);
    if (st.isFile()) return trimmed;
  } catch {
    // Not found
  }
  return null;
}

function queryWindowsRegistryDefaultValue(regKey: string): string | null {
  if (process.platform !== "win32") return null;
  try {
    const res = spawnSync("reg", ["query", regKey, "/ve"], {
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const match = res.stdout.match(/REG_(?:EXPAND_)?SZ\s+(.+)/i);
    if (!match) return null;
    let val = match[1].trim();
    // Expand simple %ProgramFiles% / %LOCALAPPDATA% if present
    val = val.replace(/%([^%]+)%/g, (_, envName: string) => process.env[envName] || "");
    return val.replace(/^"(.*)"$/, "$1").trim() || null;
  } catch {
    return null;
  }
}

function findPowerPointExe(): string | null {
  if (process.platform !== "win32") return null;

  const regKeys = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\POWERPNT.EXE",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\POWERPNT.EXE",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\POWERPNT.EXE",
  ];
  for (const key of regKeys) {
    const rawVal = queryWindowsRegistryDefaultValue(key);
    const verified = isExistingRegularFile(rawVal);
    if (verified) return verified;
  }

  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = [
    path.join(pf, "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
    path.join(pf86, "Microsoft Office", "root", "Office16", "POWERPNT.EXE"),
    path.join(pf, "Microsoft Office", "Office16", "POWERPNT.EXE"),
    path.join(pf86, "Microsoft Office", "Office16", "POWERPNT.EXE"),
    path.join(pf, "Microsoft Office", "Office15", "POWERPNT.EXE"),
    path.join(pf86, "Microsoft Office", "Office15", "POWERPNT.EXE"),
  ];
  for (const cand of candidates) {
    const verified = isExistingRegularFile(cand);
    if (verified) return verified;
  }

  return null;
}

function findLibreOfficeExe(): string | null {
  if (process.platform === "win32") {
    const appPathKeys = [
      "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\soffice.exe",
      "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\soffice.exe",
      "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\soffice.exe",
    ];
    for (const key of appPathKeys) {
      const rawVal = queryWindowsRegistryDefaultValue(key);
      const verified = isExistingRegularFile(rawVal);
      if (verified) return verified;
    }

    const unoInstallDir = queryWindowsRegistryDefaultValue(
      "HKLM\\SOFTWARE\\LibreOffice\\UNO\\InstallPath"
    );
    if (unoInstallDir) {
      const verified = isExistingRegularFile(path.join(unoInstallDir, "soffice.exe"));
      if (verified) return verified;
    }

    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const candidates = [
      path.join(pf, "LibreOffice", "program", "soffice.exe"),
      path.join(pf86, "LibreOffice", "program", "soffice.exe"),
    ];
    for (const cand of candidates) {
      const verified = isExistingRegularFile(cand);
      if (verified) return verified;
    }
    return null;
  }

  const unixCandidates = [
    "/usr/bin/soffice",
    "/usr/local/bin/soffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
  ];
  for (const cand of unixCandidates) {
    const verified = isExistingRegularFile(cand);
    if (verified) return verified;
  }
  return null;
}

/**
 * Detects locally installed Microsoft PowerPoint (`POWERPNT.EXE`) and LibreOffice (`soffice.exe`),
 * cached in `globalThis` across calls.
 */
export function detectLocalSlideOfficeTools(): LocalSlideOfficeTools {
  if (g.__mindxDemoSlideOfficeTools) {
    return g.__mindxDemoSlideOfficeTools;
  }
  const detected: LocalSlideOfficeTools = {
    powerPointExe: findPowerPointExe(),
    libreOfficeExe: findLibreOfficeExe(),
  };
  g.__mindxDemoSlideOfficeTools = detected;
  return detected;
}

const FORBIDDEN_OFFICE_ENV_REGEX =
  /(?:PASSWORD|PASS|SECRET|TOKEN|API_KEY|PRIVATE_KEY|COOKIE|AUTH|CREDENTIAL|TEACHING|LMS|GEMINI|GITHUB|OPENAI|ANTHROPIC|GOOGLE_API)/i;

function buildSanitizedOfficeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV:
      process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test"
        ? process.env.NODE_ENV
        : "production",
  };
  for (const [k, v] of Object.entries(process.env)) {
    if (k === "NODE_ENV" || typeof v !== "string" || FORBIDDEN_OFFICE_ENV_REGEX.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

function normalizePathKey(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Converts a `.pptx`/`.ppt` file to a cached `.pdf` under `os.tmpdir()/mindx-demo-slide-cache/<sha256-16>/`
 * when LibreOffice (`soffice.exe`) is installed. Returns `null` if LibreOffice is unavailable or conversion fails.
 */
export function convertPptxToCachedPdfIfPossible(
  safePptxPath: string
): { pdfPath: string; reusedCache: boolean } | null {
  const tools = detectLocalSlideOfficeTools();
  if (!tools.libreOfficeExe) {
    return null;
  }

  const raw = String(safePptxPath || "").trim();
  if (!raw || raw.includes("\0")) return null;
  const ext = path.extname(raw).toLowerCase();
  if (ext !== ".pptx" && ext !== ".ppt") return null;

  let stat: fs.Stats;
  let realPath: string;
  try {
    stat = fs.lstatSync(raw);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > MAX_PPTX_CONVERT_BYTES) {
      return null;
    }
    realPath = fs.realpathSync(raw);
  } catch {
    return null;
  }

  const cacheKey = crypto
    .createHash("sha256")
    .update(realPath)
    .digest("hex")
    .slice(0, 16);
  const cacheDir = path.join(SLIDE_PDF_CACHE_ROOT, cacheKey);
  const readyMarkerPath = path.join(cacheDir, ".ready.json");

  if (fs.existsSync(readyMarkerPath)) {
    try {
      const dirStat = fs.lstatSync(cacheDir);
      if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const realCacheDir = fs.realpathSync(cacheDir);
        const normCachePrefix = normalizePathKey(realCacheDir).endsWith(path.sep)
          ? normalizePathKey(realCacheDir)
          : normalizePathKey(realCacheDir) + path.sep;
        const meta = JSON.parse(fs.readFileSync(readyMarkerPath, "utf8")) as {
          sourcePath?: string;
          size?: number;
          mtimeMs?: number;
          pdfPath?: string;
        };
        if (
          meta.sourcePath === realPath &&
          meta.size === stat.size &&
          meta.mtimeMs === stat.mtimeMs &&
          typeof meta.pdfPath === "string" &&
          meta.pdfPath.length > 0 &&
          fs.existsSync(meta.pdfPath)
        ) {
          const pdfStat = fs.lstatSync(meta.pdfPath);
          const realPdf = fs.realpathSync(meta.pdfPath);
          if (
            !pdfStat.isSymbolicLink() &&
            pdfStat.isFile() &&
            pdfStat.size > 0 &&
            path.extname(realPdf).toLowerCase() === ".pdf" &&
            normalizePathKey(realPdf).startsWith(normCachePrefix)
          ) {
            return { pdfPath: realPdf, reusedCache: true };
          }
        }
      }
    } catch {
      // Rebuild cache below
    }
  }

  try {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const proc = spawnSync(
      tools.libreOfficeExe,
      ["--headless", "--convert-to", "pdf", "--outdir", cacheDir, realPath],
      {
        env: buildSanitizedOfficeEnv(),
        shell: false,
        windowsHide: true,
        timeout: 30000,
        stdio: "ignore",
      }
    );

    if (proc.status !== 0) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      return null;
    }

    const expectedPdfName = `${path.basename(realPath, path.extname(realPath))}.pdf`;
    let candidatePdf = path.join(cacheDir, expectedPdfName);
    if (!fs.existsSync(candidatePdf)) {
      const files = fs.readdirSync(cacheDir).filter((f) => f.toLowerCase().endsWith(".pdf"));
      if (files.length === 0) {
        fs.rmSync(cacheDir, { recursive: true, force: true });
        return null;
      }
      candidatePdf = path.join(cacheDir, files[0]);
    }

    const pdfStat = fs.lstatSync(candidatePdf);
    if (pdfStat.isSymbolicLink() || !pdfStat.isFile() || pdfStat.size <= 0) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
      return null;
    }

    const realPdfPath = fs.realpathSync(candidatePdf);
    fs.writeFileSync(
      readyMarkerPath,
      JSON.stringify({
        sourcePath: realPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        pdfPath: realPdfPath,
      }),
      "utf8"
    );

    return { pdfPath: realPdfPath, reusedCache: false };
  } catch {
    try {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
    return null;
  }
}

function unescapeXmlEntitiesSinglePass(input: string): string {
  if (!input || !input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (full, entity: string) => {
      switch (entity) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          const isHex = entity.startsWith("#x") || entity.startsWith("#X");
          const num = parseInt(isHex ? entity.slice(2) : entity.slice(1), isHex ? 16 : 10);
          if (
            !Number.isFinite(num) ||
            num <= 0 ||
            num > 0x10ffff ||
            (num >= 0xd800 && num <= 0xdfff)
          ) {
            return full;
          }
          try {
            return String.fromCodePoint(num);
          } catch {
            return full;
          }
        }
      }
    }
  );
}

function readZipEntryBounded(entry: AdmZip.IZipEntry, maxBytes: number): Buffer | null {
  try {
    const declared = Number(entry.header?.size ?? 0);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      return null;
    }
    const method = Number(entry.header?.method ?? 0);
    if (method === 0) {
      const raw = entry.getCompressedData();
      return raw.length <= maxBytes ? raw : null;
    }
    if (method === 8) {
      const compressed = entry.getCompressedData();
      const data = zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes });
      return data.length <= maxBytes ? data : null;
    }
    const data = entry.getData();
    return data.length <= maxBytes ? data : null;
  } catch {
    return null;
  }
}

function extractParagraphsFromXml(xmlFragment: string): string[] {
  const paragraphs: string[] = [];
  const pRegex = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/gi;
  let pMatch: RegExpExecArray | null;

  while ((pMatch = pRegex.exec(xmlFragment)) !== null) {
    const pBody = pMatch[1];
    const tokenRegex = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:(?:br|tab)(?:\s[^>]*)?\/>/gi;
    let tokMatch: RegExpExecArray | null;
    const chunks: string[] = [];

    while ((tokMatch = tokenRegex.exec(pBody)) !== null) {
      if (tokMatch[1] !== undefined) {
        chunks.push(unescapeXmlEntitiesSinglePass(tokMatch[1]));
      } else {
        chunks.push(" ");
      }
    }

    const text = chunks.join("").replace(/\s+/g, " ").trim();
    if (text) {
      paragraphs.push(text);
    }
  }

  return paragraphs;
}

function extractSlideTitleAndBullets(slideXml: string): {
  title: string;
  bullets: string[];
} {
  let explicitTitle = "";
  const extraTitleParagraphs: string[] = [];

  // Inspect <p:sp> blocks: drop slide-number/footer/date placeholders and capture explicit title placeholder
  const spRegex = /<p:sp(?:\s[^>]*)?>[\s\S]*?<\/p:sp>/gi;
  const cleanedXml = slideXml.replace(spRegex, (spBlock) => {
    const nvPrMatch = spBlock.match(/<p:nvSpPr\b[\s\S]*?<\/p:nvSpPr>/i);
    if (nvPrMatch) {
      const phTypeMatch = nvPrMatch[0].match(/<p:ph\b[^>]*\btype=["']([^"']+)["']/i);
      const phType = phTypeMatch ? phTypeMatch[1].toLowerCase() : "";
      if (phType === "sldnum" || phType === "ftr" || phType === "dt") {
        return "";
      }
      if ((phType === "title" || phType === "ctrtitle") && !explicitTitle) {
        const titleParas = extractParagraphsFromXml(spBlock);
        if (titleParas.length > 0) {
          explicitTitle = titleParas[0];
          for (let i = 1; i < titleParas.length; i++) {
            extraTitleParagraphs.push(titleParas[i]);
          }
          return "";
        }
      }
    }
    return spBlock;
  });

  const remainingParagraphs = [
    ...extraTitleParagraphs,
    ...extractParagraphsFromXml(cleanedXml),
  ];

  if (explicitTitle) {
    return {
      title: explicitTitle,
      bullets: remainingParagraphs,
    };
  }

  if (remainingParagraphs.length > 0 && remainingParagraphs[0].length <= MAX_SHORT_TITLE_CHARS) {
    return {
      title: remainingParagraphs[0],
      bullets: remainingParagraphs.slice(1),
    };
  }

  return {
    title: "",
    bullets: remainingParagraphs,
  };
}

function parseXmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(tag)) !== null) {
    const key = m[1];
    const val = m[2] !== undefined ? m[2] : m[3] || "";
    attrs[key] = unescapeXmlEntitiesSinglePass(val);
  }
  return attrs;
}

interface ParsedImageRel {
  id: string;
  targetNorm: string;
  mime: string;
}

function parseSlideImageRels(relsXml: string): ParsedImageRel[] {
  const rels: ParsedImageRel[] = [];
  const relRegex = /<Relationship\b[^>]*>/gi;
  let m: RegExpExecArray | null;

  while ((m = relRegex.exec(relsXml)) !== null) {
    const attrs = parseXmlAttributes(m[0]);
    const id = (attrs.Id || attrs.id || "").trim();
    const type = (attrs.Type || attrs.type || "").trim().toLowerCase();
    const targetRaw = (attrs.Target || attrs.target || "").trim();
    const targetMode = (attrs.TargetMode || attrs.targetMode || "").trim().toLowerCase();

    if (!id || !targetRaw || targetMode === "external") continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(targetRaw)) continue;

    const cleanTarget = targetRaw.replace(/\\/g, "/");
    const joined = cleanTarget.startsWith("/")
      ? cleanTarget.replace(/^\/+/, "")
      : path.posix.join("ppt/slides", cleanTarget);
    const normalized = path.posix.normalize(joined).replace(/^\/+/, "");

    if (!normalized.toLowerCase().startsWith("ppt/media/") || normalized.includes("..")) {
      continue;
    }

    const ext = path.posix.extname(normalized).toLowerCase();
    const mime = ALLOWED_PPTX_IMAGE_MIMES[ext];
    if (!mime) continue;

    // Require either standard OOXML image relationship type or direct ppt/media/ allowed image
    if (type && !type.endsWith("/image") && !type.includes("image")) {
      continue;
    }

    rels.push({
      id,
      targetNorm: normalized,
      mime,
    });
  }

  return rels;
}

function extractSlideReferencedImageOrder(slideXml: string): Array<{ rId: string; alt: string }> {
  const ordered: Array<{ rId: string; alt: string }> = [];
  const seen = new Set<string>();

  const picRegex = /<p:pic(?:\s[^>]*)?>[\s\S]*?<\/p:pic>/gi;
  let picMatch: RegExpExecArray | null;
  while ((picMatch = picRegex.exec(slideXml)) !== null) {
    const block = picMatch[0];
    const embedMatch = block.match(/\br:embed=["']([^"']+)["']/i);
    if (!embedMatch) continue;
    const rId = embedMatch[1].trim();
    if (!rId || seen.has(rId)) continue;
    seen.add(rId);

    let alt = "";
    const cNvPrMatch = block.match(/<p:cNvPr\b[^>]*>/i);
    if (cNvPrMatch) {
      const attrs = parseXmlAttributes(cNvPrMatch[0]);
      const candidateAlt = String(attrs.descr || attrs.title || "").trim();
      if (candidateAlt && !/[\\/]/.test(candidateAlt)) {
        alt = candidateAlt.slice(0, 120);
      }
    }
    ordered.push({ rId, alt });
  }

  // Catch any standalone <a:blip r:embed="..."> outside <p:pic>
  const blipRegex = /<a:blip\b[^>]*\br:embed=["']([^"']+)["'][^>]*>/gi;
  let blipMatch: RegExpExecArray | null;
  while ((blipMatch = blipRegex.exec(slideXml)) !== null) {
    const rId = blipMatch[1].trim();
    if (!rId || seen.has(rId)) continue;
    seen.add(rId);
    ordered.push({ rId, alt: "" });
  }

  return ordered;
}

/**
 * Parses a `.pptx` archive using `adm-zip` into a browser-safe JSON payload
 * (`<= 50 MB`, `<= 80` slides, `<= 4` raster images/slide at `<= 3 MB`/image).
 */
export function parsePptxForBrowserViewer(safePptxPath: string): PptxViewerPayload {
  const raw = String(safePptxPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("Đường dẫn tệp .pptx không hợp lệ.");
  }

  const ext = path.extname(raw).toLowerCase();
  if (ext !== ".pptx") {
    throw new Error("Trình xem trên trình duyệt chỉ hỗ trợ tệp .pptx.");
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(raw);
  } catch {
    throw new Error("Không tìm thấy tệp Slide .pptx.");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("Từ chối đọc symlink hoặc tệp Slide không hợp lệ.");
  }
  if (stat.size <= 0) {
    throw new Error("Tệp Slide .pptx bị rỗng.");
  }
  if (stat.size > MAX_PPTX_FILE_BYTES) {
    throw new Error("Dung lượng tệp Slide .pptx vượt quá giới hạn an toàn (50 MB).");
  }

  const realPath = fs.realpathSync(raw);
  const zip = new AdmZip(realPath);
  const entries = zip.getEntries();
  if (entries.length > MAX_PPTX_ARCHIVE_ENTRIES) {
    throw new Error("Tệp Slide .pptx chứa quá nhiều mục nội bộ vượt giới hạn an toàn.");
  }

  const entryByLowerPath = new Map<string, AdmZip.IZipEntry>();
  const slideEntries: Array<{ num: number; entry: AdmZip.IZipEntry; normPath: string }> = [];

  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const normPath = String(entry.entryName || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!normPath || normPath.includes("..") || normPath.includes("\0")) {
      continue;
    }
    const lower = normPath.toLowerCase();
    entryByLowerPath.set(lower, entry);

    const slideMatch = lower.match(/^ppt\/slides\/slide(\d+)\.xml$/);
    if (slideMatch) {
      slideEntries.push({
        num: parseInt(slideMatch[1], 10),
        entry,
        normPath,
      });
    }
  }

  slideEntries.sort((a, b) => a.num - b.num);
  const totalSlideCount = slideEntries.length;
  const truncated = totalSlideCount > MAX_PPTX_SLIDES;
  const limitedSlides = slideEntries.slice(0, MAX_PPTX_SLIDES);

  let totalDecodedImageBytes = 0;
  const slides: PptxViewerSlide[] = [];

  for (let idx = 0; idx < limitedSlides.length; idx++) {
    const item = limitedSlides[idx];
    const slideIndex = idx + 1;
    const xmlBuf = readZipEntryBounded(item.entry, MAX_PPTX_XML_ENTRY_BYTES);
    const slideXml = xmlBuf ? xmlBuf.toString("utf8") : "";

    const { title, bullets } = extractSlideTitleAndBullets(slideXml);
    const images: PptxViewerImage[] = [];

    const relsPathLower = `ppt/slides/_rels/slide${item.num}.xml.rels`;
    const relsEntry = entryByLowerPath.get(relsPathLower);
    if (relsEntry && totalDecodedImageBytes < MAX_PPTX_TOTAL_IMAGES_BYTES) {
      const relsBuf = readZipEntryBounded(relsEntry, MAX_PPTX_XML_ENTRY_BYTES);
      if (relsBuf) {
        const parsedRels = parseSlideImageRels(relsBuf.toString("utf8"));
        const relById = new Map(parsedRels.map((r) => [r.id, r]));

        const xmlOrder = extractSlideReferencedImageOrder(slideXml);
        const orderedCandidates: Array<{ rel: ParsedImageRel; alt: string }> = [];
        const usedRelIds = new Set<string>();

        for (const ref of xmlOrder) {
          const rel = relById.get(ref.rId);
          if (rel && !usedRelIds.has(rel.id)) {
            usedRelIds.add(rel.id);
            orderedCandidates.push({ rel, alt: ref.alt });
          }
        }
        for (const rel of parsedRels) {
          if (!usedRelIds.has(rel.id)) {
            usedRelIds.add(rel.id);
            orderedCandidates.push({ rel, alt: "" });
          }
        }

        const seenTargets = new Set<string>();
        for (const cand of orderedCandidates) {
          if (images.length >= MAX_IMAGES_PER_SLIDE) break;
          if (totalDecodedImageBytes >= MAX_PPTX_TOTAL_IMAGES_BYTES) break;

          const lowerTarget = cand.rel.targetNorm.toLowerCase();
          let decodedTargetLower = lowerTarget;
          try {
            decodedTargetLower = decodeURIComponent(cand.rel.targetNorm).toLowerCase();
          } catch {
            // Keep raw normalized path
          }

          const mediaEntry =
            entryByLowerPath.get(lowerTarget) || entryByLowerPath.get(decodedTargetLower);
          if (!mediaEntry) continue;

          const dedupeKey = mediaEntry.entryName.toLowerCase();
          if (seenTargets.has(dedupeKey)) continue;
          seenTargets.add(dedupeKey);

          const remainingBudget = Math.min(
            MAX_PPTX_IMAGE_BYTES,
            MAX_PPTX_TOTAL_IMAGES_BYTES - totalDecodedImageBytes
          );
          if (remainingBudget <= 0) break;

          const imgBuf = readZipEntryBounded(mediaEntry, remainingBudget);
          if (!imgBuf || imgBuf.length === 0) continue;

          totalDecodedImageBytes += imgBuf.length;
          images.push({
            dataUrl: `data:${cand.rel.mime};base64,${imgBuf.toString("base64")}`,
            alt: cand.alt || `Slide ${slideIndex} - Hình ${images.length + 1}`,
          });
        }
      }
    }

    slides.push({
      index: slideIndex,
      title,
      bullets,
      images,
    });
  }

  return {
    fileName: path.basename(realPath),
    slideCount: totalSlideCount,
    truncated,
    slides,
  };
}
