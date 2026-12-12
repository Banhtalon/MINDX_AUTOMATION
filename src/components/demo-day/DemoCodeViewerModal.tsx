"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  DemoCodeFileItem,
  DemoCodeLanguage,
  DemoProjectCodePayload,
} from "@/lib/demo-day/demo-day-helpers";

export interface DemoCodeViewerModalProps {
  isOpen: boolean;
  studentName: string;
  projectTitle: string;
  payload: DemoProjectCodePayload | null;
  loading?: boolean;
  error?: string | null;
  openingTool?: string | null;
  onClose: () => void;
  onOpenVsCode: () => void;
  onOpenGameMakerIde: () => void;
  onOpenFolder: () => void;
}

type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number";

interface CodeToken {
  text: string;
  kind: CodeTokenKind;
}

const KEYWORDS_BY_LANG: Record<DemoCodeLanguage, Set<string>> = {
  python: new Set([
    "def", "class", "return", "if", "elif", "else", "for", "while", "break", "continue",
    "import", "from", "as", "pass", "try", "except", "finally", "with", "yield", "lambda",
    "and", "or", "not", "in", "is", "True", "False", "None", "async", "await", "global", "self",
  ]),
  gml: new Set([
    "function", "var", "globalvar", "if", "else", "for", "while", "do", "until", "repeat",
    "switch", "case", "default", "break", "continue", "return", "exit", "with", "new",
    "true", "false", "noone", "self", "other", "all", "global", "undefined", "and", "or", "not", "mod", "div",
  ]),
  javascript: new Set([
    "function", "const", "let", "var", "return", "if", "else", "for", "while", "switch", "case",
    "break", "continue", "class", "extends", "new", "this", "import", "export", "from", "default",
    "async", "await", "try", "catch", "finally", "throw", "true", "false", "null", "undefined",
  ]),
  typescript: new Set([
    "function", "const", "let", "var", "return", "if", "else", "for", "while", "switch", "case",
    "break", "continue", "class", "extends", "implements", "interface", "type", "new", "this",
    "import", "export", "from", "default", "async", "await", "try", "catch", "finally", "throw",
    "true", "false", "null", "undefined", "public", "private", "readonly",
  ]),
  html: new Set([
    "html", "head", "body", "div", "span", "section", "header", "footer", "main", "nav",
    "script", "style", "link", "meta", "title", "button", "input", "form", "img", "canvas",
    "table", "tr", "td", "th", "ul", "ol", "li", "h1", "h2", "h3", "p", "a",
  ]),
  css: new Set([
    "display", "flex", "grid", "position", "color", "background", "border", "margin", "padding",
    "width", "height", "font", "transition", "transform", "animation", "media", "keyframes",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "JOIN", "LEFT", "INNER", "ON", "ORDER", "BY", "GROUP", "LIMIT",
    "AND", "OR", "NOT", "NULL", "PRIMARY", "KEY",
  ]),
  json: new Set(["true", "false", "null"]),
  text: new Set(),
};

function tokenizeCodeLine(line: string, language: DemoCodeLanguage): CodeToken[] {
  if (!line) return [{ text: " ", kind: "plain" }];
  if (language === "text") return [{ text: line, kind: "plain" }];

  const tokens: CodeToken[] = [];
  const keywords = KEYWORDS_BY_LANG[language] || KEYWORDS_BY_LANG.text;
  const isSql = language === "sql";
  const lineCommentPrefix =
    language === "python"
      ? "#"
      : language === "sql"
        ? "--"
        : language === "gml" ||
            language === "javascript" ||
            language === "typescript" ||
            language === "css"
          ? "//"
          : "";

  let i = 0;
  const n = line.length;
  let plainBuf = "";

  const flushPlain = () => {
    if (plainBuf) {
      tokens.push({ text: plainBuf, kind: "plain" });
      plainBuf = "";
    }
  };

  while (i < n) {
    if (
      lineCommentPrefix &&
      line.startsWith(lineCommentPrefix, i)
    ) {
      flushPlain();
      tokens.push({ text: line.slice(i), kind: "comment" });
      break;
    }

    const ch = line[i];

    // String literals ("...", '...', `...`)
    if (ch === '"' || ch === "'" || (ch === "`" && (language === "javascript" || language === "typescript"))) {
      flushPlain();
      let j = i + 1;
      while (j < n) {
        if (line[j] === "\\" && j + 1 < n) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      tokens.push({ text: line.slice(i, j), kind: "string" });
      i = j;
      continue;
    }

    // Numbers
    if (
      ch >= "0" &&
      ch <= "9" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))
    ) {
      flushPlain();
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxX._]/.test(line[j])) j++;
      tokens.push({ text: line.slice(i, j), kind: "number" });
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$-]/.test(line[j])) j++;
      const word = line.slice(i, j);
      const isKw = isSql ? keywords.has(word.toUpperCase()) : keywords.has(word);
      if (isKw) {
        flushPlain();
        tokens.push({ text: word, kind: "keyword" });
      } else {
        plainBuf += word;
      }
      i = j;
      continue;
    }

    plainBuf += ch;
    i++;
  }

  flushPlain();
  return tokens.length > 0 ? tokens : [{ text: " ", kind: "plain" }];
}

function tokenKindToClass(kind: CodeTokenKind): string {
  switch (kind) {
    case "comment":
      return "dd-code-tok-comment";
    case "string":
      return "dd-code-tok-string";
    case "keyword":
      return "dd-code-tok-keyword";
    case "number":
      return "dd-code-tok-number";
    default:
      return "";
  }
}

export function DemoCodeViewerModal({
  isOpen,
  studentName,
  projectTitle,
  payload,
  loading = false,
  error = null,
  openingTool = null,
  onClose,
  onOpenVsCode,
  onOpenGameMakerIde,
  onOpenFolder,
}: DemoCodeViewerModalProps) {
  const [selectedFileId, setSelectedFileId] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [fontSize, setFontSize] = useState<number>(16);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string>("");
  const modalRef = useRef<HTMLDivElement | null>(null);

  const files: DemoCodeFileItem[] = useMemo(
    () => payload?.files || [],
    [payload]
  );

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) =>
        f.displayPath.toLowerCase().includes(q) ||
        f.groupLabel.toLowerCase().includes(q)
    );
  }, [files, searchQuery]);

  const activeFile = useMemo(() => {
    if (filteredFiles.length === 0) return null;
    return (
      filteredFiles.find((f) => f.id === selectedFileId) || filteredFiles[0]
    );
  }, [filteredFiles, selectedFileId]);

  const activeLines = useMemo(() => {
    if (!activeFile) return [];
    return activeFile.content.split("\n");
  }, [activeFile]);

  // Reset active file & filter when opening or changing student payload
  useEffect(() => {
    if (isOpen) {
      setSearchQuery("");
      setSelectedFileId(payload?.files?.[0]?.id || "");
      setCopiedId("");
    }
  }, [isOpen, payload]);

  // Lock body scroll while open
  useEffect(() => {
    if (!isOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [isOpen]);

  // Fullscreen sync
  useEffect(() => {
    if (!isOpen) {
      setIsFullscreen(false);
      return;
    }
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      if (document.fullscreenElement && document.fullscreenElement === modalRef.current) {
        document.exitFullscreen?.().catch(() => {});
      }
    };
  }, [isOpen]);

  // Keyboard shortcuts inside modal (Esc to close, ArrowUp/ArrowDown to switch files)
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (document.fullscreenElement) {
          document.exitFullscreen?.().catch(() => {});
        } else {
          onClose();
        }
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && filteredFiles.length > 1) {
        e.preventDefault();
        const currIdx = Math.max(
          0,
          filteredFiles.findIndex((f) => f.id === activeFile?.id)
        );
        const nextIdx =
          e.key === "ArrowDown"
            ? Math.min(filteredFiles.length - 1, currIdx + 1)
            : Math.max(0, currIdx - 1);
        setSelectedFileId(filteredFiles[nextIdx].id);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [activeFile?.id, filteredFiles, isOpen, onClose]);

  if (!isOpen) return null;

  const handleToggleFullscreen = () => {
    const el = modalRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      el.requestFullscreen?.().catch(() => {});
    }
  };

  const handleCopyCode = () => {
    if (!activeFile) return;
    navigator.clipboard?.writeText(activeFile.content).then(() => {
      setCopiedId(activeFile.id);
      setTimeout(() => setCopiedId(""), 1800);
    }).catch(() => {});
  };

  const extTools = payload?.externalTools;

  return (
    <div
      data-testid="dd-code-modal"
      role="dialog"
      aria-modal="true"
      aria-label={`Xem mã nguồn — ${studentName}`}
      className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-2 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className={`dd-shell-card w-full flex flex-col overflow-hidden ${
          isFullscreen
            ? "h-screen max-w-none rounded-none"
            : "max-w-6xl h-[88vh] rounded-2xl"
        }`}
      >
        {/* Top Bar */}
        <div className="px-4 py-3 border-b dd-divider flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="min-w-0 flex items-center gap-2.5 flex-wrap">
            <span className="dd-pill-primary px-2.5 py-1 rounded-lg text-xs font-extrabold whitespace-nowrap">
              &lt;/&gt; Xem code
            </span>
            <h2 className="text-base sm:text-lg font-extrabold dd-title truncate">
              {studentName}
            </h2>
            {projectTitle && (
              <span className="text-xs sm:text-sm font-semibold dd-muted truncate max-w-[260px]">
                — {projectTitle}
              </span>
            )}
            {payload?.summaryLabel && (
              <span className="dd-pill-success px-2 py-0.5 rounded-md text-xs font-bold whitespace-nowrap">
                {payload.summaryLabel}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* Font size controls for classroom projector */}
            {files.length > 0 && (
              <div className="inline-flex items-center gap-1 mr-1">
                <button
                  type="button"
                  data-testid="dd-code-font-dec"
                  disabled={fontSize <= 14}
                  onClick={() => setFontSize((s) => Math.max(14, s - 2))}
                  title="Giảm cỡ chữ"
                  className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-40"
                >
                  A-
                </button>
                <span
                  data-testid="dd-code-font-size"
                  className="text-xs font-extrabold dd-muted w-9 text-center tabular-nums"
                >
                  {fontSize}px
                </span>
                <button
                  type="button"
                  data-testid="dd-code-font-inc"
                  disabled={fontSize >= 24}
                  onClick={() => setFontSize((s) => Math.min(24, s + 2))}
                  title="Phóng to chữ cho máy chiếu"
                  className="dd-btn-slide px-2 py-1 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-40"
                >
                  A+
                </button>
              </div>
            )}

            {extTools?.scratchEditorUrl && (
              <a
                href={extTools.scratchEditorUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="dd-code-open-scratch-btn"
                className="dd-btn-product mindx-dark-keep px-3 py-1.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                🧩 Mở Scratch Editor ↗
              </a>
            )}

            {extTools?.canOpenGameMakerIde && (
              <button
                type="button"
                data-testid="dd-code-open-gm-ide-btn"
                disabled={Boolean(openingTool)}
                onClick={onOpenGameMakerIde}
                className="dd-btn-slide px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {openingTool === "GM_IDE" ? "⏳ Đang mở..." : "🎮 GameMaker IDE"}
              </button>
            )}

            {extTools?.canOpenVsCode && (
              <button
                type="button"
                data-testid="dd-code-open-vscode-btn"
                disabled={Boolean(openingTool)}
                onClick={onOpenVsCode}
                className="dd-btn-slide px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {openingTool === "VSCODE" ? "⏳ Đang mở..." : "💻 Mở VS Code"}
              </button>
            )}

            {extTools?.roboticsWebUrl && (
              <a
                href={extTools.roboticsWebUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="dd-code-open-vex-btn"
                className="dd-btn-slide px-3 py-1.5 rounded-lg text-xs font-extrabold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                🤖 VEXcode Web ↗
              </a>
            )}

            {extTools?.canOpenFolder && (
              <button
                type="button"
                data-testid="dd-code-open-folder-btn"
                disabled={Boolean(openingTool)}
                onClick={onOpenFolder}
                className="dd-btn-slide px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {openingTool === "FOLDER" ? "⏳..." : "📂 Thư mục"}
              </button>
            )}

            <button
              type="button"
              data-testid="dd-code-fullscreen-btn"
              onClick={handleToggleFullscreen}
              title={isFullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"}
              className="dd-btn-slide px-2.5 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer"
            >
              {isFullscreen ? "⤢" : "⛶"}
            </button>

            <button
              type="button"
              data-testid="dd-code-close-btn"
              onClick={onClose}
              title="Đóng (Esc)"
              className="dd-btn-slide px-2.5 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Hidden Sensitive File Notice */}
        {payload && payload.hiddenSensitiveCount > 0 && (
          <div
            data-testid="dd-code-sensitive-banner"
            className="dd-pill-warning px-4 py-1.5 text-xs font-extrabold border-b dd-divider flex items-center justify-between gap-2 shrink-0"
          >
            <span>
              🔒 Đã tự động ẩn {payload.hiddenSensitiveCount} tệp cấu hình nhạy cảm (.env / khóa bí mật) để bảo mật khi chiếu lớp.
            </span>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          {loading ? (
            <div className="flex-1 flex items-center justify-center p-8 text-sm font-bold dd-muted">
              ⏳ Đang đọc mã nguồn dự án...
            </div>
          ) : error ? (
            <div className="flex-1 flex items-center justify-center p-8">
              <div className="dd-pill-error rounded-xl px-4 py-3 text-sm font-bold max-w-lg text-center">
                {error}
              </div>
            </div>
          ) : files.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="text-base font-extrabold dd-title">
                {payload?.sourceKind === "SCRATCH"
                  ? "Dự án Scratch sử dụng khối lệnh trực quan"
                  : payload?.summaryLabel || "Chưa có tệp mã nguồn văn bản để xem trực tiếp"}
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {extTools?.scratchEditorUrl && (
                  <a
                    href={extTools.scratchEditorUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="dd-btn-product mindx-dark-keep px-4 py-2.5 rounded-xl text-sm font-extrabold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    🧩 Mở Scratch Editor xem khối lệnh ↗
                  </a>
                )}
                {extTools?.canOpenGameMakerIde && (
                  <button
                    type="button"
                    disabled={Boolean(openingTool)}
                    onClick={onOpenGameMakerIde}
                    className="dd-btn-product mindx-dark-keep px-4 py-2.5 rounded-xl text-sm font-extrabold cursor-pointer"
                  >
                    🎮 Mở GameMaker IDE
                  </button>
                )}
                {extTools?.canOpenFolder && (
                  <button
                    type="button"
                    disabled={Boolean(openingTool)}
                    onClick={onOpenFolder}
                    className="dd-btn-slide px-4 py-2.5 rounded-xl text-sm font-extrabold cursor-pointer"
                  >
                    📂 Mở thư mục bài làm
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* Left File List */}
              <div className="w-full md:w-64 lg:w-72 border-b md:border-b-0 md:border-r dd-divider flex flex-col shrink-0 max-h-48 md:max-h-none">
                {files.length > 6 && (
                  <div className="p-2 border-b dd-divider shrink-0">
                    <input
                      type="text"
                      data-testid="dd-code-search-input"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Tìm tên tệp..."
                      className="dd-input w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold focus:outline-none"
                    />
                  </div>
                )}

                <div className="flex-1 overflow-y-auto p-2 space-y-1">
                  {filteredFiles.map((file) => {
                    const isActive = file.id === activeFile?.id;
                    return (
                      <button
                        key={file.id}
                        type="button"
                        data-testid={`dd-code-file-${file.id}`}
                        onClick={() => setSelectedFileId(file.id)}
                        className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                          isActive
                            ? "dd-queue-active font-extrabold"
                            : "dd-queue-idle font-semibold"
                        }`}
                      >
                        <span className="truncate" title={file.displayPath}>
                          {file.displayPath}
                        </span>
                        <span className="text-[11px] opacity-80 shrink-0 tabular-nums">
                          {file.lineCount}d
                        </span>
                      </button>
                    );
                  })}
                  {filteredFiles.length === 0 && (
                    <div className="text-xs font-semibold dd-muted px-2 py-3 text-center">
                      Không khớp tệp nào.
                    </div>
                  )}
                </div>
              </div>

              {/* Right Code Pane */}
              <div className="flex-1 min-w-0 flex flex-col dd-code-surface">
                {activeFile && (
                  <>
                    <div className="px-4 py-2 border-b dd-divider flex items-center justify-between gap-2 shrink-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          data-testid="dd-code-active-path"
                          className="text-xs sm:text-sm font-extrabold dd-title truncate"
                        >
                          {activeFile.displayPath}
                        </span>
                        <span className="dd-pill-primary px-2 py-0.5 rounded text-[11px] font-bold uppercase shrink-0">
                          {activeFile.language}
                        </span>
                        <span className="text-xs font-bold dd-muted shrink-0 tabular-nums">
                          {activeFile.lineCount} dòng
                        </span>
                      </div>

                      <button
                        type="button"
                        onClick={handleCopyCode}
                        className="dd-btn-slide px-2.5 py-1 rounded-lg text-xs font-bold cursor-pointer shrink-0"
                      >
                        {copiedId === activeFile.id ? "✓ Đã copy" : "📋 Copy"}
                      </button>
                    </div>

                    <div
                      data-testid="dd-code-content"
                      className="flex-1 overflow-auto p-3 sm:p-4 font-mono leading-relaxed"
                      style={{ fontSize: `${fontSize}px` }}
                    >
                      <div className="min-w-max">
                        {activeLines.map((line, lineIdx) => {
                          const lineTokens = tokenizeCodeLine(line, activeFile.language);
                          return (
                            <div key={lineIdx} className="flex items-start">
                              <span className="dd-code-gutter pr-4 text-right select-none tabular-nums w-10 sm:w-12 shrink-0">
                                {lineIdx + 1}
                              </span>
                              <span className="whitespace-pre dd-code-text">
                                {lineTokens.map((tok, tIdx) => {
                                  const cls = tokenKindToClass(tok.kind);
                                  return cls ? (
                                    <span key={tIdx} className={cls}>
                                      {tok.text}
                                    </span>
                                  ) : (
                                    <React.Fragment key={tIdx}>{tok.text}</React.Fragment>
                                  );
                                })}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
