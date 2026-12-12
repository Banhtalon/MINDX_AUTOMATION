"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface DemoSpinWheelStudent {
  studentId: string;
  fullName: string;
  projectTitle: string;
  thumbnailUrl?: string;
  excluded: boolean;
  completed: boolean;
}

export interface DemoSpinWheelModalProps {
  isOpen: boolean;
  students: DemoSpinWheelStudent[];
  busy?: boolean;
  onClose: () => void;
  onApplyOrder: (
    orderedPresentIds: string[],
    startStudentId?: string
  ) => Promise<void> | void;
}

interface WheelSliceColor {
  bg: string;
  fg: string;
}

interface ConfettiParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  angle: number;
  spin: number;
  life: number;
  maxLife: number;
}

const TWO_PI = Math.PI * 2;
const POINTER_ANGLE = -Math.PI / 2; // 12 o'clock on Canvas 2D

/**
 * High-contrast Neo-Brutalism wheel slice palette.
 * Every (bg, fg) pair is verified >= 7.6:1 contrast (WCAG AAA).
 */
const WHEEL_SLICE_PALETTE: WheelSliceColor[] = [
  { bg: "#facc15", fg: "#0f172a" }, // Vivid Yellow / Ink (11.7:1)
  { bg: "#1e40af", fg: "#ffffff" }, // Royal Blue / White (8.8:1)
  { bg: "#34d399", fg: "#0f172a" }, // Mint Emerald / Ink (9.3:1)
  { bg: "#9f1239", fg: "#ffffff" }, // Crimson Rose / White (8.0:1)
  { bg: "#38bdf8", fg: "#0f172a" }, // Sky Cyan / Ink (8.3:1)
  { bg: "#5b21b6", fg: "#ffffff" }, // Deep Violet / White (9.0:1)
  { bg: "#fb923c", fg: "#0f172a" }, // Vibrant Tangerine / Ink (7.9:1)
  { bg: "#115e59", fg: "#ffffff" }, // Rich Teal / White (7.6:1)
  { bg: "#f9a8d4", fg: "#0f172a" }, // Neo Pink / Ink (9.8:1)
  { bg: "#a3e635", fg: "#0f172a" }, // Neo Lime / Ink (11.8:1)
];

const CONFETTI_COLORS = [
  "#facc15",
  "#2563eb",
  "#10b981",
  "#f43f5e",
  "#38bdf8",
  "#fb923c",
  "#a855f7",
];

function secureRandomFloat(): number {
  if (typeof window !== "undefined" && window.crypto?.getRandomValues) {
    const buf = new Uint32Array(1);
    window.crypto.getRandomValues(buf);
    return buf[0] / 0x100000000;
  }
  return Math.random();
}

function fisherYatesShuffle<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(secureRandomFloat() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function formatWheelSliceName(fullName: string): string {
  const words = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 3) {
    return words.slice(-2).join(" ");
  }
  return words.join(" ") || "Học viên";
}

function getSliceColor(index: number, total: number): WheelSliceColor {
  const paletteLen = WHEEL_SLICE_PALETTE.length;
  // Prevent the last slice wrapping onto the exact same color as slice 0
  if (total > 1 && index === total - 1 && index % paletteLen === 0) {
    return WHEEL_SLICE_PALETTE[2];
  }
  return WHEEL_SLICE_PALETTE[index % paletteLen];
}

function getSliceIndexAtPointer(rotation: number, count: number): number {
  if (count <= 0) return -1;
  const sliceAngle = TWO_PI / count;
  const rel = (((POINTER_ANGLE - rotation) % TWO_PI) + TWO_PI) % TWO_PI;
  return Math.floor(rel / sliceAngle) % count;
}

function shouldUseFastSpin(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement?.dataset?.demoFastSpin === "1") {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isDarkThemeActive(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function easeOutCubic(t: number): number {
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

function fitTextWithEllipsis(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && ctx.measureText(`${clipped}…`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}…`;
}

export function DemoSpinWheelModal({
  isOpen,
  students,
  busy = false,
  onClose,
  onApplyOrder,
}: DemoSpinWheelModalProps) {
  const presentStudents = useMemo(
    () => students.filter((s) => !s.excluded),
    [students]
  );
  const studentMap = useMemo(() => {
    const map = new Map<string, DemoSpinWheelStudent>();
    for (const s of presentStudents) {
      map.set(s.studentId, s);
    }
    return map;
  }, [presentStudents]);

  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const [pendingWinnerId, setPendingWinnerId] = useState<string | null>(null);
  const [isSpinning, setIsSpinning] = useState(false);
  const [applying, setApplying] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [themeVersion, setThemeVersion] = useState(0);

  const wheelCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const confettiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rotationRef = useRef<number>(0);
  const pointerWobbleRef = useRef<number>(0);
  const spinRafRef = useRef<number | null>(null);
  const confettiRafRef = useRef<number | null>(null);
  const confettiParticlesRef = useRef<ConfettiParticle[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const lastClickAudioMsRef = useRef<number>(0);
  const soundEnabledRef = useRef<boolean>(true);
  const wasOpenRef = useRef<boolean>(false);

  soundEnabledRef.current = soundEnabled;

  // Remaining students currently drawn as wheel slices
  const remainingStudents = useMemo(() => {
    const pickedSet = new Set(pickedIds);
    return presentStudents.filter((s) => !pickedSet.has(s.studentId));
  }, [presentStudents, pickedIds]);

  const pickedStudents = useMemo(
    () =>
      pickedIds
        .map((id) => studentMap.get(id))
        .filter((s): s is DemoSpinWheelStudent => Boolean(s)),
    [pickedIds, studentMap]
  );

  const pendingWinner = useMemo(() => {
    if (!pendingWinnerId) return null;
    return (
      remainingStudents.find((s) => s.studentId === pendingWinnerId) || null
    );
  }, [pendingWinnerId, remainingStudents]);

  const stopAnimations = useCallback(() => {
    if (spinRafRef.current !== null) {
      cancelAnimationFrame(spinRafRef.current);
      spinRafRef.current = null;
    }
    if (confettiRafRef.current !== null) {
      cancelAnimationFrame(confettiRafRef.current);
      confettiRafRef.current = null;
    }
    confettiParticlesRef.current = [];
    const confettiCanvas = confettiCanvasRef.current;
    if (confettiCanvas) {
      const cctx = confettiCanvas.getContext("2d");
      if (cctx) {
        cctx.clearRect(0, 0, confettiCanvas.width, confettiCanvas.height);
      }
    }
  }, []);

  // Reset modal session cleanly when opening
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      stopAnimations();
      setPickedIds([]);
      setPendingWinnerId(null);
      setIsSpinning(false);
      setApplying(false);
      rotationRef.current = 0;
      pointerWobbleRef.current = 0;
    } else if (!isOpen && wasOpenRef.current) {
      stopAnimations();
      setIsSpinning(false);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, stopAnimations]);

  // Prune any stale IDs if roster changes while open
  useEffect(() => {
    if (!isOpen) return;
    setPickedIds((prev) => {
      const next = prev.filter((id) => studentMap.has(id));
      return next.length === prev.length ? prev : next;
    });
    setPendingWinnerId((prev) => (prev && studentMap.has(prev) ? prev : null));
  }, [isOpen, studentMap]);

  // Cleanup animations and Web Audio context on unmount
  useEffect(() => {
    return () => {
      stopAnimations();
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopAnimations]);

  // Lock background page scroll while modal is open
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // Watch html[data-theme] attribute changes to re-render wheel shadow/rim cleanly
  useEffect(() => {
    if (!isOpen || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => {
      setThemeVersion((v) => v + 1);
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => obs.disconnect();
  }, [isOpen]);

  // Escape key to close when not mid-spin
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSpinning && !applying && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isSpinning, applying, busy, onClose]);

  const getAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === "undefined") return null;
    try {
      const win = window as Window & {
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctor = window.AudioContext || win.webkitAudioContext;
      if (!Ctor) return null;
      if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
        audioCtxRef.current = new Ctor();
      }
      if (audioCtxRef.current.state === "suspended") {
        audioCtxRef.current.resume().catch(() => {});
      }
      return audioCtxRef.current;
    } catch {
      return null;
    }
  }, []);

  const playPegClick = useCallback(() => {
    if (!soundEnabledRef.current) return;
    const nowMs = performance.now();
    if (nowMs - lastClickAudioMsRef.current < 26) return;
    lastClickAudioMsRef.current = nowMs;

    const ctx = getAudioContext();
    if (!ctx) return;
    try {
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(920, t);
      osc.frequency.exponentialRampToValueAtTime(220, t + 0.028);

      gain.gain.setValueAtTime(0.085, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.032);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.036);
    } catch {
      // Ignore audio errors on headless/restricted devices
    }
  }, [getAudioContext]);

  const playWinChord = useCallback(() => {
    if (!soundEnabledRef.current) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    try {
      const notes = [523.25, 659.25, 783.99, 1046.5]; // C5 - E5 - G5 - C6
      const baseTime = ctx.currentTime;
      notes.forEach((freq, idx) => {
        const start = baseTime + idx * 0.065;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = idx === notes.length - 1 ? "triangle" : "sine";
        osc.frequency.setValueAtTime(freq, start);

        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.08, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, start + 0.55);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.58);
      });
    } catch {
      // Ignore audio errors on headless/restricted devices
    }
  }, [getAudioContext]);

  const drawWheel = useCallback(
    (
      slices: DemoSpinWheelStudent[],
      rotation: number,
      wobbleRad: number
    ) => {
      const canvas = wheelCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cssSize = Math.max(340, Math.min(400, canvas.clientWidth || 360));
      const targetPx = Math.round(cssSize * dpr);
      if (canvas.width !== targetPx || canvas.height !== targetPx) {
        canvas.width = targetPx;
        canvas.height = targetPx;
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cssSize, cssSize);

      const dark = isDarkThemeActive();
      const inkColor = "#0f172a";
      const shadowColor = dark ? "#020617" : "#0f172a";
      const cx = cssSize / 2;
      const cy = cssSize / 2 + 8; // Room at top for 12-o'clock pointer
      const outerRadius = cssSize / 2 - 22;
      const wheelRadius = outerRadius - 9;

      // Hard Neo-Brutalism offset circle shadow
      ctx.beginPath();
      ctx.arc(cx + 5, cy + 5, outerRadius, 0, TWO_PI);
      ctx.fillStyle = shadowColor;
      ctx.fill();

      // Outer Neo-Brutalism rim ring
      ctx.beginPath();
      ctx.arc(cx, cy, outerRadius, 0, TWO_PI);
      ctx.fillStyle = dark ? "#1e293b" : "#f8fafc";
      ctx.fill();
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = inkColor;
      ctx.stroke();

      const count = slices.length;

      if (count === 0) {
        // All students picked or empty state
        ctx.beginPath();
        ctx.arc(cx, cy, wheelRadius, 0, TWO_PI);
        ctx.fillStyle = "#dcfce7";
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = inkColor;
        ctx.stroke();

        ctx.fillStyle = inkColor;
        ctx.font = "800 16px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(
          presentStudents.length === 0 ? "Chưa có học viên" : "Đã xếp đủ thứ tự!",
          cx,
          cy
        );
      } else {
        const sliceAngle = TWO_PI / count;
        const fontSize =
          count <= 5 ? 15 : count <= 8 ? 13.5 : count <= 12 ? 12 : 10.5;
        const hubRadius = 26;
        const maxLabelWidth = wheelRadius - hubRadius - 24;

        for (let i = 0; i < count; i++) {
          const startAngle = rotation + i * sliceAngle;
          const endAngle = startAngle + sliceAngle;
          const color = getSliceColor(i, count);

          // Slice fill & 2.5px ink border
          ctx.beginPath();
          if (count === 1) {
            ctx.arc(cx, cy, wheelRadius, 0, TWO_PI);
          } else {
            ctx.moveTo(cx, cy);
            ctx.arc(cx, cy, wheelRadius, startAngle, endAngle);
            ctx.closePath();
          }
          ctx.fillStyle = color.bg;
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = inkColor;
          ctx.stroke();

          // Radiating student short name
          const midAngle = startAngle + sliceAngle / 2;
          const shortName = formatWheelSliceName(slices[i].fullName);
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(count === 1 ? -Math.PI / 2 : midAngle);
          ctx.font = `800 ${fontSize}px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
          ctx.fillStyle = color.fg;
          ctx.textBaseline = "middle";

          if (count === 1) {
            ctx.textAlign = "center";
            ctx.fillText(
              fitTextWithEllipsis(ctx, shortName, wheelRadius * 1.4),
              0,
              -(wheelRadius * 0.48)
            );
          } else {
            ctx.textAlign = "right";
            const label = fitTextWithEllipsis(ctx, shortName, maxLabelWidth);
            ctx.fillText(label, wheelRadius - 14, 0);
          }
          ctx.restore();
        }

        // Decorative rim pegs at every slice boundary (or 8 pegs when N=1)
        const pegCount = count === 1 ? 8 : count;
        const pegRingRadius = wheelRadius + 4.5;
        for (let i = 0; i < pegCount; i++) {
          const pegAngle = rotation + (i * TWO_PI) / pegCount;
          const px = cx + Math.cos(pegAngle) * pegRingRadius;
          const py = cy + Math.sin(pegAngle) * pegRingRadius;
          ctx.beginPath();
          ctx.arc(px, py, 3.6, 0, TWO_PI);
          ctx.fillStyle = "#facc15";
          ctx.fill();
          ctx.lineWidth = 1.6;
          ctx.strokeStyle = inkColor;
          ctx.stroke();
        }

        // Center Hub Cap (Neo-Brutalism Medallion)
        ctx.beginPath();
        ctx.arc(cx + 2, cy + 2, hubRadius, 0, TWO_PI);
        ctx.fillStyle = shadowColor;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(cx, cy, hubRadius, 0, TWO_PI);
        ctx.fillStyle = "#facc15";
        ctx.fill();
        ctx.lineWidth = 3;
        ctx.strokeStyle = inkColor;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, hubRadius - 6, 0, TWO_PI);
        ctx.fillStyle = "#ffffff";
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = inkColor;
        ctx.stroke();

        ctx.fillStyle = inkColor;
        ctx.font = "900 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("★", cx, cy + 0.5);
      }

      // Bold 12-o'clock Pointer Arrow with subtle wobble on divider pass
      ctx.save();
      const pivotX = cx;
      const pivotY = cy - outerRadius - 6;
      ctx.translate(pivotX, pivotY);
      ctx.rotate(wobbleRad);

      // Pointer hard shadow
      ctx.beginPath();
      ctx.moveTo(2, 34);
      ctx.lineTo(-14, 4);
      ctx.lineTo(18, 4);
      ctx.closePath();
      ctx.fillStyle = shadowColor;
      ctx.fill();

      // Pointer body
      ctx.beginPath();
      ctx.moveTo(0, 32);
      ctx.lineTo(-15, 2);
      ctx.lineTo(15, 2);
      ctx.closePath();
      ctx.fillStyle = "#ef4444";
      ctx.fill();
      ctx.lineWidth = 2.8;
      ctx.lineJoin = "round";
      ctx.strokeStyle = inkColor;
      ctx.stroke();

      // Top pivot cap
      ctx.beginPath();
      ctx.arc(0, 4, 6.5, 0, TWO_PI);
      ctx.fillStyle = "#facc15";
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = inkColor;
      ctx.stroke();

      ctx.restore();
      ctx.restore();
    },
    [presentStudents.length]
  );

  // Redraw wheel whenever slices, open state, viewport size, or theme changes (and not mid-RAF)
  useEffect(() => {
    if (!isOpen || isSpinning) return;
    drawWheel(remainingStudents, rotationRef.current, 0);
    const handleResize = () => {
      drawWheel(remainingStudents, rotationRef.current, 0);
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [isOpen, isSpinning, remainingStudents, themeVersion, drawWheel]);

  const launchConfetti = useCallback(() => {
    if (prefersReducedMotion()) return;
    const canvas = confettiCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (confettiRafRef.current !== null) {
      cancelAnimationFrame(confettiRafRef.current);
      confettiRafRef.current = null;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth || 380;
    const height = canvas.clientHeight || 380;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    const originX = width / 2;
    const originY = height * 0.34;
    const particles: ConfettiParticle[] = [];

    for (let i = 0; i < 64; i++) {
      const spreadAngle = -Math.PI + secureRandomFloat() * Math.PI * 2;
      const speed = 2.8 + secureRandomFloat() * 6.5;
      particles.push({
        x: originX + (secureRandomFloat() - 0.5) * 32,
        y: originY + (secureRandomFloat() - 0.5) * 20,
        vx: Math.cos(spreadAngle) * speed,
        vy: Math.sin(spreadAngle) * speed - 3.6,
        size: 6 + secureRandomFloat() * 5,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        angle: secureRandomFloat() * TWO_PI,
        spin: (secureRandomFloat() - 0.5) * 0.32,
        life: 0,
        maxLife: 75 + Math.floor(secureRandomFloat() * 35),
      });
    }
    confettiParticlesRef.current = particles;

    const tick = () => {
      const list = confettiParticlesRef.current;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      let alive = 0;
      for (const p of list) {
        p.life += 1;
        if (p.life >= p.maxLife) continue;
        alive += 1;
        p.vy += 0.22; // gravity
        p.vx *= 0.985;
        p.x += p.vx;
        p.y += p.vy;
        p.angle += p.spin;

        const alpha = Math.max(0, 1 - p.life / p.maxLife);
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.angle);
        ctx.fillStyle = p.color;
        ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.72);
        ctx.lineWidth = 1;
        ctx.strokeStyle = "#0f172a";
        ctx.strokeRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.72);
        ctx.restore();
      }
      ctx.restore();

      if (alive > 0) {
        confettiRafRef.current = requestAnimationFrame(tick);
      } else {
        confettiRafRef.current = null;
      }
    };

    confettiRafRef.current = requestAnimationFrame(tick);
  }, []);

  const handleSpin = useCallback(() => {
    if (isSpinning || applying || busy) return;

    // If a winner is currently displayed, commit them to pickedIds first before spinning the rest
    let activePickedIds = pickedIds;
    if (pendingWinnerId && !pickedIds.includes(pendingWinnerId)) {
      activePickedIds = [...pickedIds, pendingWinnerId];
      setPickedIds(activePickedIds);
      setPendingWinnerId(null);
    }

    const pickedSet = new Set(activePickedIds);
    const activeSlices = presentStudents.filter(
      (s) => !pickedSet.has(s.studentId)
    );
    if (activeSlices.length === 0) return;

    // Warm up AudioContext synchronously inside user click gesture
    if (soundEnabledRef.current) {
      getAudioContext();
    }

    const fastSpin = shouldUseFastSpin();
    const durationMs = fastSpin ? 250 : 4200;
    const targetIdx = Math.floor(secureRandomFloat() * activeSlices.length);
    const targetStudent = activeSlices[targetIdx];

    const sliceAngle = TWO_PI / activeSlices.length;
    const offsetFraction = 0.2 + secureRandomFloat() * 0.6;
    const targetRel = (targetIdx + offsetFraction) * sliceAngle;
    const desiredMod =
      (((POINTER_ANGLE - targetRel) % TWO_PI) + TWO_PI) % TWO_PI;

    const startRot = rotationRef.current;
    const currentMod = ((startRot % TWO_PI) + TWO_PI) % TWO_PI;
    const deltaMod = (((desiredMod - currentMod) % TWO_PI) + TWO_PI) % TWO_PI;
    const fullTurns = fastSpin ? 1 : 5 + Math.floor(secureRandomFloat() * 3); // 5-7 full rotations
    const totalDelta = fullTurns * TWO_PI + deltaMod;
    const endRot = startRot + totalDelta;

    setIsSpinning(true);
    setPendingWinnerId(null);
    pointerWobbleRef.current = 0;

    let lastSliceIdx = getSliceIndexAtPointer(startRot, activeSlices.length);
    const startTime = performance.now();

    const animate = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      const eased = easeOutCubic(progress);
      const currentRot = startRot + totalDelta * eased;
      rotationRef.current = currentRot;

      const currentSliceIdx = getSliceIndexAtPointer(
        currentRot,
        activeSlices.length
      );
      if (currentSliceIdx !== lastSliceIdx) {
        lastSliceIdx = currentSliceIdx;
        // Kick pointer slightly counter-clockwise as peg flicks past
        pointerWobbleRef.current = -0.34;
        if (!fastSpin) {
          playPegClick();
        }
      } else {
        pointerWobbleRef.current *= 0.8;
        if (Math.abs(pointerWobbleRef.current) < 0.005) {
          pointerWobbleRef.current = 0;
        }
      }

      drawWheel(activeSlices, currentRot, pointerWobbleRef.current);

      if (progress < 1) {
        spinRafRef.current = requestAnimationFrame(animate);
      } else {
        spinRafRef.current = null;
        rotationRef.current = endRot;
        pointerWobbleRef.current = 0;
        drawWheel(activeSlices, endRot, 0);
        setIsSpinning(false);
        setPendingWinnerId(targetStudent.studentId);
        playWinChord();
        launchConfetti();
      }
    };

    spinRafRef.current = requestAnimationFrame(animate);
  }, [
    applying,
    busy,
    drawWheel,
    getAudioContext,
    isSpinning,
    launchConfetti,
    pendingWinnerId,
    pickedIds,
    playPegClick,
    playWinChord,
    presentStudents,
  ]);

  const handleStageNow = useCallback(async () => {
    if (!pendingWinner || isSpinning || applying || busy) return;
    const committed = pickedIds.includes(pendingWinner.studentId)
      ? pickedIds
      : [...pickedIds, pendingWinner.studentId];
    const committedSet = new Set(committed);
    const restIds = presentStudents
      .filter((s) => !committedSet.has(s.studentId))
      .map((s) => s.studentId);
    const finalOrder = [...committed, ...restIds];

    setApplying(true);
    try {
      await onApplyOrder(finalOrder, pendingWinner.studentId);
      onClose();
    } catch {
      // Caller handles displaying save error
    } finally {
      setApplying(false);
    }
  }, [
    applying,
    busy,
    isSpinning,
    onApplyOrder,
    onClose,
    pendingWinner,
    pickedIds,
    presentStudents,
  ]);

  const handleSpinNext = useCallback(() => {
    if (!pendingWinner || isSpinning || applying || busy) return;
    setPickedIds((prev) =>
      prev.includes(pendingWinner.studentId)
        ? prev
        : [...prev, pendingWinner.studentId]
    );
    setPendingWinnerId(null);
  }, [applying, busy, isSpinning, pendingWinner]);

  const handleFinishRest = useCallback(() => {
    if (isSpinning || applying || busy) return;
    const basePicked =
      pendingWinnerId && !pickedIds.includes(pendingWinnerId)
        ? [...pickedIds, pendingWinnerId]
        : [...pickedIds];
    const baseSet = new Set(basePicked);
    const unpickedIds = presentStudents
      .filter((s) => !baseSet.has(s.studentId))
      .map((s) => s.studentId);
    if (unpickedIds.length === 0 && !pendingWinnerId) return;

    const shuffledRest = fisherYatesShuffle(unpickedIds);
    setPickedIds([...basePicked, ...shuffledRest]);
    setPendingWinnerId(null);
  }, [applying, busy, isSpinning, pendingWinnerId, pickedIds, presentStudents]);

  const handleReset = useCallback(() => {
    if (isSpinning || applying || busy) return;
    stopAnimations();
    setPickedIds([]);
    setPendingWinnerId(null);
    rotationRef.current = 0;
    pointerWobbleRef.current = 0;
  }, [applying, busy, isSpinning, stopAnimations]);

  const handleApplyOrder = useCallback(async () => {
    if (isSpinning || applying || busy || presentStudents.length === 0) return;
    const committed =
      pendingWinnerId && !pickedIds.includes(pendingWinnerId)
        ? [...pickedIds, pendingWinnerId]
        : [...pickedIds];
    const committedSet = new Set(committed);
    const restIds = presentStudents
      .filter((s) => !committedSet.has(s.studentId))
      .map((s) => s.studentId);
    const finalOrder = [...committed, ...restIds];
    if (finalOrder.length === 0) return;

    setApplying(true);
    try {
      await onApplyOrder(finalOrder, finalOrder[0]);
      onClose();
    } catch {
      // Caller handles displaying save error
    } finally {
      setApplying(false);
    }
  }, [
    applying,
    busy,
    isSpinning,
    onApplyOrder,
    onClose,
    pendingWinnerId,
    pickedIds,
    presentStudents,
  ]);

  if (!isOpen) return null;

  const effectiveRemainingCount = pendingWinner
    ? Math.max(0, remainingStudents.length - 1)
    : remainingStudents.length;
  const canSpin =
    !isSpinning &&
    !applying &&
    !busy &&
    (pendingWinner ? remainingStudents.length > 1 : remainingStudents.length > 0);
  const canFinishRest =
    !isSpinning &&
    !applying &&
    !busy &&
    (effectiveRemainingCount > 0 || Boolean(pendingWinner));
  const canReset =
    !isSpinning &&
    !applying &&
    !busy &&
    (pickedIds.length > 0 || Boolean(pendingWinnerId));
  const canApply =
    !isSpinning && !applying && !busy && presentStudents.length > 0;
  const winnerTurnNumber = pickedIds.length + 1;

  return (
    <div
      className="fixed inset-0 z-50 cm-modal-backdrop flex items-center justify-center p-2.5 sm:p-4 overflow-hidden"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSpinning && !applying && !busy) {
          onClose();
        }
      }}
    >
      <div
        data-testid="dd-wheel-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Vòng quay chọn thứ tự thi Demo"
        className="dd-shell-card rounded-2xl w-full max-w-5xl max-h-[95vh] flex flex-col overflow-hidden"
      >
        {/* Top Modal Bar */}
        <div className="px-4 py-2.5 border-b-2 dd-divider flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-base sm:text-lg font-extrabold dd-title truncate">
              🎡 Vòng quay bốc thăm
            </h2>
            <span className="dd-pill-primary px-2.5 py-0.5 rounded-lg text-xs font-extrabold whitespace-nowrap">
              {presentStudents.length} có mặt
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="dd-wheel-sound-btn"
              onClick={() => setSoundEnabled((prev) => !prev)}
              title={soundEnabled ? "Tắt âm thanh vòng quay" : "Bật âm thanh vòng quay"}
              className="dd-btn-slide px-3 py-1.5 rounded-xl text-xs font-extrabold cursor-pointer whitespace-nowrap"
            >
              {soundEnabled ? "🔊 Âm thanh" : "🔇 Tắt tiếng"}
            </button>

            <button
              type="button"
              data-testid="dd-wheel-close-btn"
              disabled={isSpinning || applying}
              onClick={onClose}
              aria-label="Đóng vòng quay"
              className="dd-btn-slide w-9 h-9 rounded-xl text-sm font-black inline-flex items-center justify-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body: Left Wheel Stage + Right Order Panel */}
        <div className="p-3 sm:p-4 grid grid-cols-1 lg:grid-cols-12 gap-4 overflow-y-auto flex-1 min-h-0">
          {/* Left: High-DPI Wheel + Spin CTA + Winner Card */}
          <div className="lg:col-span-7 flex flex-col items-center justify-between gap-3">
            <div className="relative flex items-center justify-center w-[356px] h-[356px] xl:w-[392px] xl:h-[392px] shrink-0">
              <canvas
                ref={wheelCanvasRef}
                className="w-full h-full block select-none"
                aria-label="Vòng quay học viên"
              />
              <canvas
                ref={confettiCanvasRef}
                className="pointer-events-none absolute inset-0 w-full h-full"
                aria-hidden="true"
              />
            </div>

            {pendingWinner ? (
              <div
                data-testid="dd-wheel-winner-card"
                className="w-full rounded-xl p-3.5 bg-[#fef9c3] text-[#0f172a] border-2 border-[#0f172a] shadow-[3px_3px_0_#0f172a] dark:bg-[#1e293b] dark:text-[#f8fafc] dark:border-[#facc15] dark:shadow-[3px_3px_0_#020617] space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-black bg-[#facc15] text-[#0f172a] border-2 border-[#0f172a]">
                    🏆 Lượt #{winnerTurnNumber}
                  </span>
                  <span className="text-xs font-extrabold truncate max-w-[65%]">
                    {pendingWinner.projectTitle || "Sản phẩm cuối khóa"}
                  </span>
                </div>

                <div className="text-lg sm:text-xl font-black tracking-tight truncate">
                  {pendingWinner.fullName}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    data-testid="dd-wheel-stage-now-btn"
                    disabled={applying || busy}
                    onClick={() => void handleStageNow()}
                    className="neo-btn-emerald mindx-dark-keep py-2.5 px-3 rounded-xl text-xs sm:text-sm font-black text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    🎤 Lên sân khấu ngay
                  </button>

                  <button
                    type="button"
                    data-testid="dd-wheel-spin-next-btn"
                    disabled={applying || busy}
                    onClick={handleSpinNext}
                    className="neo-btn-yellow py-2.5 px-3 rounded-xl text-xs sm:text-sm font-black text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    🎡 Quay tiếp bạn kế
                  </button>
                </div>
              </div>
            ) : (
              <div className="w-full flex items-center justify-center">
                <button
                  type="button"
                  data-testid="dd-wheel-spin-btn"
                  disabled={!canSpin}
                  onClick={handleSpin}
                  className="neo-btn-yellow w-full max-w-sm py-3 px-6 rounded-xl text-base sm:text-lg font-black text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  {isSpinning ? "🎡 ĐANG QUAY..." : "🎡 QUAY NGAY"}
                </button>
              </div>
            )}
          </div>

          {/* Right: Live "Thứ tự thi" Panel */}
          <div className="lg:col-span-5 dd-subtle-box rounded-xl p-3 flex flex-col justify-between gap-3 min-h-[260px]">
            <div className="flex items-center justify-between gap-2 pb-2 border-b dd-divider">
              <span className="text-sm font-extrabold uppercase tracking-wide dd-title">
                Thứ tự thi
              </span>
              <span className="dd-pill-warning px-2.5 py-0.5 rounded-lg text-xs font-extrabold whitespace-nowrap">
                Còn {effectiveRemainingCount} bạn
              </span>
            </div>

            <div className="flex-1 overflow-y-auto space-y-1.5 pr-0.5 max-h-[300px] lg:max-h-[330px]">
              {pickedStudents.length === 0 && !pendingWinner ? (
                <div className="h-full min-h-[120px] flex items-center justify-center text-center px-3">
                  <span className="text-xs sm:text-sm font-bold dd-muted">
                    Bấm QUAY NGAY để chọn bạn đầu tiên
                  </span>
                </div>
              ) : (
                <>
                  {pickedStudents.map((stu, idx) => (
                    <div
                      key={stu.studentId}
                      className="dd-queue-idle px-2.5 py-2 rounded-xl flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="dd-pill-primary px-2 py-0.5 rounded-md text-xs font-black shrink-0">
                          #{idx + 1}
                        </span>
                        <span className="text-xs sm:text-sm font-extrabold truncate">
                          {stu.fullName}
                        </span>
                      </div>
                      {stu.completed && (
                        <span className="dd-pill-success px-1.5 py-0.5 rounded text-xs font-extrabold shrink-0">
                          ✓
                        </span>
                      )}
                    </div>
                  ))}

                  {pendingWinner && (
                    <div className="dd-queue-active px-2.5 py-2 rounded-xl flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="px-2 py-0.5 rounded-md text-xs font-black bg-[#facc15] text-[#0f172a] border border-[#0f172a] shrink-0">
                          #{pickedStudents.length + 1}
                        </span>
                        <span className="text-xs sm:text-sm font-black truncate">
                          {pendingWinner.fullName}
                        </span>
                      </div>
                      <span className="text-xs font-extrabold shrink-0">🏆</span>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Bottom Controls */}
            <div className="space-y-2 pt-2 border-t dd-divider shrink-0">
              <button
                type="button"
                data-testid="dd-wheel-finish-rest-btn"
                disabled={!canFinishRest}
                onClick={handleFinishRest}
                className="dd-btn-slide w-full py-2 px-3 rounded-xl text-xs sm:text-sm font-extrabold text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                ⚡ Xếp nhanh phần còn lại
              </button>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="dd-wheel-reset-btn"
                  disabled={!canReset}
                  onClick={handleReset}
                  className="dd-btn-slide py-2 px-3 rounded-xl text-xs sm:text-sm font-extrabold text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  ↺ Quay lại
                </button>

                <button
                  type="button"
                  data-testid="dd-wheel-apply-btn"
                  disabled={!canApply}
                  onClick={() => void handleApplyOrder()}
                  className="dd-btn-product mindx-dark-keep py-2 px-3 rounded-xl text-xs sm:text-sm font-extrabold text-center cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  ✅ Lưu thứ tự
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
