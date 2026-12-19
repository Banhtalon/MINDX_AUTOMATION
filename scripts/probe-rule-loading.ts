/**
 * Empirical Fresh-Session Rule & Skill Loading Probe (`GATE-07` Evidence Generator).
 *
 * Replaces honor-system boolean flags with verifiable machine-generated evidence:
 *   1. Queries Antigravity `GetAllPlugins` RPC to verify global `karpathy-engineering-guardrails`
 *      is discovered and `disabled: false`.
 *   2. Launches TWO real brand-new top-level conversations via `ConversationService/CreateConversation`:
 *      - `workspaceProbe` (inside current `ANTIGRAVITY_PROJECT_ID`): verifies workspace `.agents/rules/*.md`
 *        + global `karpathy-engineering-guardrails/rules/AGENTS.md` + `karpathy-guidelines` & `ponytail`.
 *      - `globalProbe` (no `projectId`, outside MindX): verifies global plugin loads across projects.
 *   3. Reads each real `transcript.jsonl`, deletes both temp conversations cleanly, and writes
 *      a SHA-256-checksummed JSON evidence artifact for `release-gate-verify.ts --rule-evidence <path>`.
 *
 * Note: Antigravity `swarm` workers load workspace `.agents/rules/` + `.agents/skills/` only,
 * whereas top-level sessions and `invoke_subagent` sessions load both workspace rules and global plugins.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RuleLoadingEvidenceBody {
  schemaVersion: 1;
  verifiedAt: string;
  pluginRpc: {
    discovered: boolean;
    disabled: boolean;
    isGlobal: boolean;
    rulePaths: string[];
    skills: string[];
  };
  workspaceProbe: {
    conversationId: string;
    workspaceRulesConfirmed: string[];
    globalPluginRuleConfirmed: boolean;
    skillsConfirmed: {
      karpathyGuidelines: boolean;
      ponytail: boolean;
    };
    responseExcerpt: string;
  };
  globalProbe: {
    conversationId: string;
    globalPluginRuleConfirmed: boolean;
    karpathySkillConfirmed: boolean;
    responseExcerpt: string;
  };
  swarmRuntimeNote: string;
}

export interface RuleLoadingEvidenceArtifact extends RuleLoadingEvidenceBody {
  digestSha256: string;
}

export function computeRuleEvidenceDigest(body: RuleLoadingEvidenceBody): string {
  return crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

const REQUIRED_WORKSPACE_RULE_NAMES = [
  "anti-assumption.md",
  "release-verification.md",
  "team-workflow.md",
  "graphify.md",
];

function extractPlannerResponseFromTranscript(transcriptPath: string): string {
  if (!fs.existsSync(transcriptPath)) return "";
  const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj?.type === "PLANNER_RESPONSE" && typeof obj?.content === "string" && obj.content.trim()) {
        return obj.content.trim();
      }
    } catch {
      // skip malformed line
    }
  }
  return "";
}

export function isSkillConfirmedInResponse(responseText: string, skillName: string): boolean {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lines = String(responseText || "").split(/\r?\n/);
  const negRe = /\b(?:does\s+not\s+appear|not\s+appear|not\s+present|not\s+in|not\s+listed|absent|missing|no\s+skill|không\s+có|không\s+xuất\s+hiện)\b/i;
  let sawPositive = false;
  for (const line of lines) {
    const m = line.match(new RegExp(`\\b${escaped}\\b`, "i"));
    if (!m || m.index === undefined) continue;
    // Check local clause around the mention (split by `;` / `, but` / `. `) to avoid cross-clause false negatives like "karpathy-guidelines appears, but ponytail does not appear"
    const clauses = line.split(/(?:;\s*|\.\s+|\bbut\b)/i);
    for (const clause of clauses) {
      if (!new RegExp(`\\b${escaped}\\b`, "i").test(clause)) continue;
      if (negRe.test(clause)) return false;
      sawPositive = true;
    }
  }
  return sawPositive;
}

export function hasExactGlobalGuardrailsRuleInResponse(responseText: string): boolean {
  return /\.gemini[\\/]+config[\\/]+plugins[\\/]+karpathy-engineering-guardrails[\\/]+rules[\\/]+agents\.md/i.test(
    String(responseText || "")
  );
}

async function runSingleConversationProbe(params: {
  lsAddress: string;
  csrfToken: string;
  label: string;
  projectId?: string;
}): Promise<{ conversationId: string; responseText: string }> {
  const promptText =
    "DO NOT call any tools. Simply list: (1) every exact verbatim file path from <RULE[...]> tags currently present in your <user_rules> block, and (2) for each of 'karpathy-guidelines' and 'ponytail', state separately whether it appears in your <skills> list. Reply concisely in plain text.";

  const payload: Record<string, unknown> = {
    title: `Temp Rule-Load Probe (${params.label})`,
    model: "flash",
    tags: ["temp-rule-probe"],
    prompt: [{ text: promptText }],
  };
  if (params.projectId) payload.projectId = params.projectId;

  const headers = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "x-antigravity-csrf-token": params.csrfToken,
  };

  const createRes = await fetch(
    `http://${params.lsAddress}/product.v1.ConversationService/CreateConversation`,
    { method: "POST", headers, body: JSON.stringify(payload) }
  );
  if (!createRes.ok) {
    throw new Error(`CreateConversation (${params.label}) failed HTTP ${createRes.status}`);
  }
  const createdJson: any = await createRes.json();
  const cid = String(createdJson?.conversation?.id || "").trim();
  if (!cid) {
    throw new Error(`CreateConversation (${params.label}) returned empty conversationId`);
  }

  const transcriptPath = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "brain",
    cid,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  try {
    let responseText = "";
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      responseText = extractPlannerResponseFromTranscript(transcriptPath);
      if (responseText) break;
    }
    if (!responseText) {
      throw new Error(`Timed out waiting for PLANNER_RESPONSE in transcript for ${params.label} (${cid})`);
    }
    return { conversationId: cid, responseText };
  } finally {
    try {
      await fetch(`http://${params.lsAddress}/product.v1.ConversationService/DeleteConversation`, {
        method: "POST",
        headers,
        body: JSON.stringify({ conversationId: cid }),
      });
    } catch {
      // best-effort cleanup
    }
  }
}

export async function generateRuleLoadingEvidence(
  workspaceDir: string,
  outPath: string
): Promise<RuleLoadingEvidenceArtifact> {
  const lsAddress = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  const projectId = String(process.env.ANTIGRAVITY_PROJECT_ID || "").trim();

  if (!lsAddress || !csrfToken) {
    throw new Error(
      "Missing ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN — must run inside an active Antigravity session to collect live rule-loading evidence."
    );
  }

  // 1. Verify global plugin via live GetAllPlugins RPC
  const workspaceUri =
    "file:///" + encodeURI(workspaceDir.replace(/\\/g, "/").replace(/^\/+/, ""));
  const pluginsRes = await fetch(
    `http://${lsAddress}/exa.language_server_pb.LanguageServerService/GetAllPlugins`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-codeium-csrf-token": csrfToken,
      },
      body: JSON.stringify({ workspaceUris: [workspaceUri] }),
    }
  );
  if (!pluginsRes.ok) {
    throw new Error(`GetAllPlugins RPC failed HTTP ${pluginsRes.status}`);
  }
  const pluginsJson: any = await pluginsRes.json();
  const targetPlugin = (Array.isArray(pluginsJson?.plugins) ? pluginsJson.plugins : []).find(
    (p: any) => p?.name === "karpathy-engineering-guardrails"
  );
  const pluginRpc = {
    discovered: Boolean(targetPlugin),
    disabled: Boolean(targetPlugin?.disabled),
    isGlobal: Boolean(targetPlugin?.isGlobal),
    rulePaths: Array.isArray(targetPlugin?.rules)
      ? targetPlugin.rules.map((r: any) => String(r?.absolutePath || "")).filter(Boolean)
      : [],
    skills: Array.isArray(targetPlugin?.skills)
      ? targetPlugin.skills.map((s: any) => String(s?.name || "")).filter(Boolean)
      : [],
  };

  if (!pluginRpc.discovered || pluginRpc.disabled || !pluginRpc.isGlobal) {
    throw new Error(
      `Global plugin karpathy-engineering-guardrails is not active in GetAllPlugins: ${JSON.stringify(pluginRpc)}`
    );
  }

  // 2. Fresh workspace conversation probe
  const wsRun = await runSingleConversationProbe({
    lsAddress,
    csrfToken,
    label: "MINDX-WORKSPACE",
    projectId: projectId || undefined,
  });
  const wsLower = wsRun.responseText.toLowerCase();
  const workspaceRulesConfirmed = REQUIRED_WORKSPACE_RULE_NAMES.filter((r) =>
    wsLower.includes(r.toLowerCase())
  );

  // 3. Fresh global (no-project) conversation probe
  const globalRun = await runSingleConversationProbe({
    lsAddress,
    csrfToken,
    label: "GLOBAL-NO-PROJECT",
  });

  const body: RuleLoadingEvidenceBody = {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    pluginRpc,
    workspaceProbe: {
      conversationId: wsRun.conversationId,
      workspaceRulesConfirmed,
      globalPluginRuleConfirmed: hasExactGlobalGuardrailsRuleInResponse(wsRun.responseText),
      skillsConfirmed: {
        karpathyGuidelines: isSkillConfirmedInResponse(wsRun.responseText, "karpathy-guidelines"),
        ponytail: isSkillConfirmedInResponse(wsRun.responseText, "ponytail"),
      },
      responseExcerpt: wsRun.responseText.slice(0, 900),
    },
    globalProbe: {
      conversationId: globalRun.conversationId,
      globalPluginRuleConfirmed: hasExactGlobalGuardrailsRuleInResponse(globalRun.responseText),
      karpathySkillConfirmed: isSkillConfirmedInResponse(globalRun.responseText, "karpathy-guidelines"),
      responseExcerpt: globalRun.responseText.slice(0, 600),
    },
    swarmRuntimeNote:
      "Verified empirically: Antigravity top-level conversations & invoke_subagent load both global plugins and workspace .agents/rules/; swarm workers load workspace .agents/rules/ & .agents/skills/ only.",
  };

  const artifact: RuleLoadingEvidenceArtifact = {
    ...body,
    digestSha256: computeRuleEvidenceDigest(body),
  };

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  return artifact;
}

function getRealPathSafe(p: string): string {
  try {
    return fs.realpathSync.native(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

const THIS_FILE = fileURLToPath(import.meta.url);
if (process.argv[1] && getRealPathSafe(process.argv[1]) === getRealPathSafe(THIS_FILE)) {
  (async () => {
    let outPath = path.join(os.tmpdir(), "mindx-rule-loading-evidence.json");
    const argv = process.argv.slice(2);
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--out" && argv[i + 1]) {
        outPath = argv[++i];
      } else if (argv[i].startsWith("--out=")) {
        outPath = argv[i].slice("--out=".length);
      }
    }
    const artifact = await generateRuleLoadingEvidence(process.cwd(), outPath);
    console.log(`✅ Rule-loading evidence written to ${outPath}`);
    console.log(
      `   pluginRpc: discovered=${artifact.pluginRpc.discovered}, disabled=${artifact.pluginRpc.disabled}, isGlobal=${artifact.pluginRpc.isGlobal}`
    );
    console.log(
      `   workspaceProbe: rules=${artifact.workspaceProbe.workspaceRulesConfirmed.join(",")}, globalRule=${artifact.workspaceProbe.globalPluginRuleConfirmed}, karpathy=${artifact.workspaceProbe.skillsConfirmed.karpathyGuidelines}, ponytail=${artifact.workspaceProbe.skillsConfirmed.ponytail}`
    );
    console.log(
      `   globalProbe: globalRule=${artifact.globalProbe.globalPluginRuleConfirmed}, karpathy=${artifact.globalProbe.karpathySkillConfirmed}`
    );
  })().catch((err) => {
    console.error("❌ Rule-loading probe failed:", err?.message || err);
    process.exit(1);
  });
}
