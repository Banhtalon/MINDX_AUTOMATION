export interface CodeParseResult {
  success: boolean;
  subjectType: "PYTHON" | "JUPYTER" | "PYQT6" | "WEB" | "SQL" | "TEXT";
  extractedText: string;
  summary: {
    fileName: string;
    extension: string;
    lineCount: number;
    functions: string[];
    classes: string[];
    signalsAndSlots?: string[];
    htmlTags?: string[];
    notebookCells?: number;
  };
  errorReason?: string;
}

/**
 * Checks whether a buffer appears to be binary/corrupted rather than valid UTF-8 text.
 */
export function isCorruptedBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const checkLen = Math.min(buf.length, 8192);
  let nullBytes = 0;
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0x00) {
      nullBytes++;
    }
  }
  if (nullBytes > 0) return true;

  const decoded = buf.toString("utf8");
  // Excessive replacement characters (\uFFFD) indicate invalid UTF-8 encoding
  const replacementCount = (decoded.match(/\uFFFD/g) || []).length;
  if (replacementCount > 5 && replacementCount / Math.max(1, decoded.length) > 0.02) {
    return true;
  }
  return false;
}

/**
 * Checks whether a buffer starts with a known non-text binary magic signature
 * (archives, executables, images, PDFs) so misnamed extensionless binaries stay PARSE_ERROR.
 */
function hasKnownBinaryMagicHeader(buf: Buffer): boolean {
  if (!buf || buf.length < 2) return false;
  // ZIP / DOCX / SB3 / YYZ (PK\x03\x04, PK\x05\x06, PK\x07\x08)
  if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return true;
  // Windows PE / DOS executable (MZ)
  if (buf[0] === 0x4d && buf[1] === 0x5a && buf.length >= 64) return true;
  // ELF executable
  if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
  // Mach-O (Fat BE/LE, 32-bit BE/LE, 64-bit BE/LE)
  if (buf.length >= 4) {
    const b0 = buf[0], b1 = buf[1], b2 = buf[2], b3 = buf[3];
    if (
      (b0 === 0xca && b1 === 0xfe && b2 === 0xba && b3 === 0xbe) ||
      (b0 === 0xbe && b1 === 0xba && b2 === 0xfe && b3 === 0xca) ||
      (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && b3 === 0xce) ||
      (b0 === 0xce && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
      (b0 === 0xfe && b1 === 0xed && b2 === 0xfa && b3 === 0xcf) ||
      (b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe)
    ) {
      return true;
    }
  }
  // PNG
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  // JPEG
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  // PDF
  if (buf.length >= 5 && buf.toString("ascii", 0, 5) === "%PDF-") return true;
  // RAR / 7z / GIF / WEBP
  if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "Rar!") return true;
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) return true;
  if (buf.length >= 4 && buf.toString("ascii", 0, 4) === "GIF8") return true;
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return true;
  return false;
}

/**
 * Safely infers a source-code extension (`.py`, `.ipynb`, `.ui`, `.html`, `.js`, `.css`, `.json`, `.txt`)
 * for student submissions uploaded WITHOUT a filename extension (e.g. `ktra`, `BTKT___nh_k__1`, `btvn4`).
 * Rejects empty, binary, or corrupted buffers so unsafe files always stay `PARSE_ERROR`.
 */
export function detectExtensionForExtensionlessBuffer(buffer: Buffer): {
  ok: boolean;
  inferredExt: string;
  reason?: string;
} {
  if (!buffer || buffer.length === 0) {
    return { ok: false, inferredExt: "", reason: "Tệp không có phần mở rộng bị rỗng (0 byte)." };
  }
  if (hasKnownBinaryMagicHeader(buffer) || isCorruptedBinaryBuffer(buffer)) {
    return {
      ok: false,
      inferredExt: "",
      reason: "Tệp không có phần mở rộng chứa dữ liệu nhị phân hoặc bị hỏng, không phải tệp mã nguồn văn bản.",
    };
  }
  const rawText = buffer.toString("utf8").replace(/^\uFEFF/, "");
  // Strict zero-tolerance for invalid UTF-8 replacement bytes (\uFFFD) in extensionless files
  if (rawText.includes("\uFFFD")) {
    return {
      ok: false,
      inferredExt: "",
      reason: "Tệp không có phần mở rộng chứa byte UTF-8 không hợp lệ (nhị phân hoặc bị hỏng).",
    };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, inferredExt: "", reason: "Tệp không có phần mở rộng chỉ chứa khoảng trắng." };
  }
  // Reject ANY non-printable ASCII control character (excluding \t, \n, \r) in extensionless files
  const checkLen = Math.min(trimmed.length, 8192);
  for (let i = 0; i < checkLen; i++) {
    const code = trimmed.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return {
        ok: false,
        inferredExt: "",
        reason: "Tệp không có phần mở rộng chứa ký tự điều khiển nhị phân không hợp lệ.",
      };
    }
  }

  // 1. Jupyter Notebook JSON
  if (trimmed.startsWith("{") && trimmed.includes('"cells"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.cells)) {
        return { ok: true, inferredExt: ".ipynb" };
      }
    } catch {}
  }

  // 2. PyQt6 UI XML
  if (trimmed.includes("<ui") && trimmed.includes("</ui>") && trimmed.includes("<widget")) {
    return { ok: true, inferredExt: ".ui" };
  }

  // 3. HTML document
  if (/<!doctype\s+html\b|<html\b|(<head\b[\s\S]*<body\b)/i.test(trimmed)) {
    return { ok: true, inferredExt: ".html" };
  }

  // 4. Python source code (strong Python syntax markers)
  const hasStrongPythonSyntax =
    /(?:^|\n)\s*(?:def\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\(|class\s+[a-zA-Z_][a-zA-Z0-9_]*\s*[:(]|import\s+[a-zA-Z_][a-zA-Z0-9_.]*|from\s+[a-zA-Z_][a-zA-Z0-9_.]*\s+import\b|elif\b|if\s+__name__\s*==)/m.test(
      trimmed
    );
  const hasPythonIoAndColonBlock =
    /(?:^|\n)\s*(?:print|input)\s*\(/m.test(trimmed) &&
    /(?:^|\n)\s*(?:if|for|while|try|except|with)\b[^\n]*:\s*(?:#.*)?$/m.test(trimmed);
  if (hasStrongPythonSyntax || hasPythonIoAndColonBlock) {
    return { ok: true, inferredExt: ".py" };
  }

  // 5. JavaScript / TypeScript
  if (
    /(?:^|\n)\s*(?:function\s+[a-zA-Z_$][\w$]*\s*\(|(?:const|let|var)\s+[a-zA-Z_$][\w$]*\s*=|document\.|window\.|console\.log\()/m.test(
      trimmed
    )
  ) {
    return { ok: true, inferredExt: ".js" };
  }

  // 6. CSS stylesheet
  if (/[.#]?[a-zA-Z][\w-]*\s*\{[^}]*:\s*[^;]+;/.test(trimmed) && !/[<>]/.test(trimmed)) {
    return { ok: true, inferredExt: ".css" };
  }

  // 7. Generic JSON
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      JSON.parse(trimmed);
      return { ok: true, inferredExt: ".json" };
    } catch {}
  }

  // 8. Clean UTF-8 plain text fallback
  return { ok: true, inferredExt: ".txt" };
}

/**
 * Parses source code files:
 * - Python (.py)
 * - Jupyter Notebook (.ipynb)
 * - PyQt6 Designer XML (.ui) & Qt Style Sheet (.qss)
 * - Web & Plain code (.html, .css, .js, .ts, .jsx, .tsx, .sql, .txt, .json)
 */
export function parseCodeBuffer(
  buffer: Buffer,
  fileName: string,
  extension: string
): CodeParseResult {
  const ext = extension.toLowerCase();

  if (buffer.length === 0) {
    return {
      success: false,
      subjectType: "TEXT",
      extractedText: "",
      summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
      errorReason: `File '${fileName}' rỗng (0 byte), không có mã nguồn để chấm.`,
    };
  }

  if (isCorruptedBinaryBuffer(buffer)) {
    return {
      success: false,
      subjectType: "TEXT",
      extractedText: "",
      summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
      errorReason: `File '${fileName}' bị hỏng hoặc chứa dữ liệu nhị phân không thể đọc dưới dạng văn bản UTF-8.`,
    };
  }

  const rawText = buffer.toString("utf8").replace(/^\uFEFF/, "");
  if (rawText.trim().length === 0) {
    return {
      success: false,
      subjectType: "TEXT",
      extractedText: "",
      summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
      errorReason: `File '${fileName}' chỉ chứa khoảng trắng, không có nội dung bài làm.`,
    };
  }

  // 1. Jupyter Notebook (.ipynb)
  if (ext === ".ipynb") {
    try {
      const nb = JSON.parse(rawText);
      if (!nb || !Array.isArray(nb.cells)) {
        return {
          success: false,
          subjectType: "JUPYTER",
          extractedText: "",
          summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
          errorReason: `File Jupyter Notebook '${fileName}' không hợp lệ (thiếu mảng 'cells' trong JSON).`,
        };
      }

      const sections: string[] = [];
      const functions: string[] = [];
      const classes: string[] = [];
      let totalCodeLines = 0;

      nb.cells.forEach((cell: any, idx: number) => {
        const cellType = String(cell?.cell_type || "unknown");
        const sourceLines = Array.isArray(cell?.source)
          ? cell.source.join("")
          : String(cell?.source || "");

        if (cellType === "code") {
          const lines = sourceLines.split(/\r?\n/);
          totalCodeLines += lines.length;
          for (const line of lines) {
            const fnMatch = line.match(/^\s*def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
            if (fnMatch) functions.push(fnMatch[1]);
            const clsMatch = line.match(/^\s*class\s+([a-zA-Z_][a-zA-Z0-9_]*)/);
            if (clsMatch) classes.push(clsMatch[1]);
          }

          const outputTexts: string[] = [];
          if (Array.isArray(cell?.outputs)) {
            for (const out of cell.outputs) {
              if (out?.text) {
                outputTexts.push(Array.isArray(out.text) ? out.text.join("") : String(out.text));
              } else if (out?.data?.["text/plain"]) {
                const plain = out.data["text/plain"];
                outputTexts.push(Array.isArray(plain) ? plain.join("") : String(plain));
              } else if (out?.ename || out?.evalue) {
                outputTexts.push(`[Runtime Error] ${out.ename || ""}: ${out.evalue || ""}`);
              }
            }
          }

          sections.push(
            `--- [Cell #${idx + 1} - CODE] ---\n${sourceLines.trim() || "(Trống)"}${
              outputTexts.length > 0
                ? `\n--- [Cell #${idx + 1} - OUTPUT] ---\n${outputTexts.join("\n").trim()}`
                : ""
            }`
          );
        } else if (cellType === "markdown" && sourceLines.trim()) {
          sections.push(`--- [Cell #${idx + 1} - MARKDOWN] ---\n${sourceLines.trim()}`);
        }
      });

      if (sections.length === 0) {
        return {
          success: false,
          subjectType: "JUPYTER",
          extractedText: "",
          summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
          errorReason: `File Jupyter Notebook '${fileName}' không có bất kỳ cell code hoặc nội dung nào.`,
        };
      }

      const header = [
        `=== JUPYTER NOTEBOOK: ${fileName} ===`,
        `Tổng số cell: ${nb.cells.length} | Tổng dòng code: ${totalCodeLines}`,
        functions.length > 0 ? `Hàm (def): ${functions.join(", ")}` : null,
        classes.length > 0 ? `Lớp (class): ${classes.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join("\n");

      return {
        success: true,
        subjectType: "JUPYTER",
        extractedText: `${header}\n\n${sections.join("\n\n")}`,
        summary: {
          fileName,
          extension: ext,
          lineCount: totalCodeLines,
          functions,
          classes,
          notebookCells: nb.cells.length,
        },
      };
    } catch (err: any) {
      return {
        success: false,
        subjectType: "JUPYTER",
        extractedText: "",
        summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
        errorReason: `Không thể đọc JSON của Jupyter Notebook '${fileName}': ${err?.message || "JSON hỏng"}`,
      };
    }
  }

  // 2. PyQt6 UI XML (.ui)
  if (ext === ".ui") {
    const trimmed = rawText.trim();
    if (!trimmed.includes("<ui") || !trimmed.includes("</ui>") || !trimmed.includes("<widget")) {
      return {
        success: false,
        subjectType: "PYQT6",
        extractedText: "",
        summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
        errorReason: `File giao diện PyQt6 '${fileName}' không đúng định dạng XML (<ui>...<widget>...</ui>).`,
      };
    }

    const lines = rawText.split(/\r?\n/);
    const widgetMatches = Array.from(
      rawText.matchAll(/<widget\s+class="([^"]+)"\s+name="([^"]+)"/g)
    ).map((m) => `${m[2]} (${m[1]})`);
    const connectionMatches = Array.from(
      rawText.matchAll(/<signal>([^<]+)<\/signal>[\s\S]*?<slot>([^<]+)<\/slot>/g)
    ).map((m) => `${m[1]} -> ${m[2]}`);

    const header = [
      `=== PYQT6 DESIGNER UI: ${fileName} ===`,
      `Số dòng XML: ${lines.length}`,
      `Danh sách Widgets (${widgetMatches.length}): ${widgetMatches.join(", ") || "Không có"}`,
      connectionMatches.length > 0
        ? `Kết nối Signal/Slot trong UI: ${connectionMatches.join(", ")}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      success: true,
      subjectType: "PYQT6",
      extractedText: `${header}\n\n${rawText}`,
      summary: {
        fileName,
        extension: ext,
        lineCount: lines.length,
        functions: [],
        classes: widgetMatches,
        signalsAndSlots: connectionMatches,
      },
    };
  }

  // 3. Python (.py) or Qt Style Sheet (.qss)
  if (ext === ".py" || ext === ".qss") {
    const lines = rawText.split(/\r?\n/);
    const functions: string[] = [];
    const classes: string[] = [];
    const signalsAndSlots: string[] = [];

    for (const line of lines) {
      const fnMatch = line.match(/^\s*def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
      if (fnMatch) functions.push(fnMatch[1]);
      const clsMatch = line.match(/^\s*class\s+([a-zA-Z_][a-zA-Z0-9_]*)/);
      if (clsMatch) classes.push(clsMatch[1]);
      if (/\.connect\s*\(|pyqtSignal|loadUi\s*\(/i.test(line)) {
        signalsAndSlots.push(line.trim());
      }
    }

    const isPyQt =
      ext === ".qss" ||
      /PyQt6|PyQt5|PySide6|QMainWindow|QApplication|QWidget|loadUi/i.test(rawText);

    const numberedCode = lines
      .map((line, i) => `${String(i + 1).padStart(3, " ")} | ${line}`)
      .join("\n");

    const header = [
      `=== ${isPyQt ? "PYQT6 / PYTHON" : "PYTHON SOURCE"}: ${fileName} ===`,
      `Số dòng: ${lines.length}`,
      functions.length > 0 ? `Hàm (def): ${functions.join(", ")}` : null,
      classes.length > 0 ? `Lớp (class): ${classes.join(", ")}` : null,
      signalsAndSlots.length > 0
        ? `Signal/Slot & UI Loader: ${signalsAndSlots.slice(0, 15).join(" ; ")}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      success: true,
      subjectType: isPyQt ? "PYQT6" : "PYTHON",
      extractedText: `${header}\n\n${numberedCode}`,
      summary: {
        fileName,
        extension: ext,
        lineCount: lines.length,
        functions,
        classes,
        signalsAndSlots,
      },
    };
  }

  // 4. Web (.html, .css, .js, .ts, .jsx, .tsx)
  if ([".html", ".htm", ".css", ".js", ".ts", ".jsx", ".tsx"].includes(ext)) {
    const lines = rawText.split(/\r?\n/);
    const functions: string[] = [];
    const htmlTags: string[] = [];

    if (ext === ".html" || ext === ".htm") {
      const tagMatches = Array.from(rawText.matchAll(/<\s*([a-zA-Z][a-zA-Z0-9-]*)\b/g)).map((m) =>
        m[1].toLowerCase()
      );
      const uniqueTags = Array.from(new Set(tagMatches));
      htmlTags.push(...uniqueTags);
    }

    if ([".js", ".ts", ".jsx", ".tsx", ".html", ".htm"].includes(ext)) {
      for (const line of lines) {
        const fnDecl = line.match(
          /(?:function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)|const\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>)/
        );
        if (fnDecl) {
          functions.push(fnDecl[1] || fnDecl[2]);
        }
      }
    }

    const numberedCode = lines
      .map((line, i) => `${String(i + 1).padStart(3, " ")} | ${line}`)
      .join("\n");

    const header = [
      `=== WEB SOURCE (${ext.toUpperCase()}): ${fileName} ===`,
      `Số dòng: ${lines.length}`,
      htmlTags.length > 0 ? `Thẻ HTML sử dụng: ${htmlTags.join(", ")}` : null,
      functions.length > 0 ? `Hàm JS/TS: ${functions.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      success: true,
      subjectType: "WEB",
      extractedText: `${header}\n\n${numberedCode}`,
      summary: {
        fileName,
        extension: ext,
        lineCount: lines.length,
        functions,
        classes: [],
        htmlTags,
      },
    };
  }

  // 5. CSV Dataset (.csv) - RFC-4180 compliant bounded summary (header columns + row count + first 5 data rows)
  if (ext === ".csv") {
    const records: string[][] = [];
    let currentRow: string[] = [];
    let currentField = "";
    let inQuotes = false;

    for (let i = 0; i < rawText.length; i++) {
      const ch = rawText[i];
      if (inQuotes) {
        if (ch === '"') {
          if (rawText[i + 1] === '"') {
            currentField += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          currentField += ch;
        }
      } else {
        if (ch === '"' && currentField.trim().length === 0) {
          currentField = "";
          inQuotes = true;
        } else if (ch === ",") {
          currentRow.push(currentField);
          currentField = "";
        } else if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && rawText[i + 1] === "\n") {
            i++;
          }
          currentRow.push(currentField);
          currentField = "";
          if (currentRow.some((cell) => cell.trim().length > 0)) {
            records.push(currentRow);
          }
          currentRow = [];
        } else {
          currentField += ch;
        }
      }
    }

    if (inQuotes) {
      return {
        success: false,
        subjectType: "TEXT",
        extractedText: "",
        summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
        errorReason: `File CSV '${fileName}' bị lỗi cú pháp (dấu ngoặc kép chưa đóng).`,
      };
    }

    if (currentField.length > 0 || currentRow.length > 0) {
      currentRow.push(currentField);
      if (currentRow.some((cell) => cell.trim().length > 0)) {
        records.push(currentRow);
      }
    }

    if (records.length === 0) {
      return {
        success: false,
        subjectType: "TEXT",
        extractedText: "",
        summary: { fileName, extension: ext, lineCount: 0, functions: [], classes: [] },
        errorReason: `File CSV '${fileName}' không có dòng dữ liệu hợp lệ.`,
      };
    }

    const headerRow = records[0] || [];
    const columns = headerRow
      .map((c) => c.replace(/\r?\n/g, " ").trim())
      .filter(Boolean);
    const previewLines = records
      .slice(0, 6)
      .map(
        (row, i) =>
          `${String(i + 1).padStart(3, " ")} | ${row
            .map((cell) => cell.replace(/\r?\n/g, " ⏎ "))
            .join(",")
            .slice(0, 200)}`
      )
      .join("\n");
    const dataRowCount = Math.max(0, records.length - 1);

    return {
      success: true,
      subjectType: "TEXT",
      extractedText: [
        `=== CSV DATASET: ${fileName} ===`,
        `Số dòng dữ liệu: ${dataRowCount} | Số cột: ${columns.length} (${columns.slice(0, 15).join(", ") || "Không xác định"})`,
        `Mẫu dữ liệu đầu bảng (tối đa 5 dòng):`,
        previewLines,
      ].join("\n"),
      summary: {
        fileName,
        extension: ext,
        lineCount: records.length,
        functions: [],
        classes: columns.slice(0, 15),
      },
    };
  }

  // 6. SQL / Plain Text / Other code (.sql, .txt, .json, .md)
  const lines = rawText.split(/\r?\n/);
  const numberedCode = lines
    .map((line, i) => `${String(i + 1).padStart(3, " ")} | ${line}`)
    .join("\n");

  return {
    success: true,
    subjectType: ext === ".sql" ? "SQL" : "TEXT",
    extractedText: `=== FILE (${ext.toUpperCase()}): ${fileName} (${lines.length} dòng) ===\n\n${numberedCode}`,
    summary: {
      fileName,
      extension: ext,
      lineCount: lines.length,
      functions: [],
      classes: [],
    },
  };
}
