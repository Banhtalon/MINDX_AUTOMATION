import { config, getDynamicAdminConfig, getDynamicSmtpAndEmailConfig } from "../config";

const ENV_SECRET_KEY_RE = /(?:password|passwd|api_?key|secret|token)/i;

const RAW_EMAIL_ADDRESS_RE =
  /(^|[^A-Za-z0-9._%+-])([A-Za-z0-9._%+-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,})(?![A-Za-z0-9])/g;
const ENCODED_EMAIL_ADDRESS_RE =
  /(^|[^A-Za-z0-9._%+-]|%(?:20|2C|3B|3C|3E|22|27|0A|0D|09|3A|3D|28|29|5B|5D|2F))((?:[A-Za-z0-9._+-]|%(?!40|20|2C|3B|3C|3E|22|27|0A|0D|09|3A|3D|28|29|5B|5D|2F)[0-9A-Fa-f]{2})+%40(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.|%2E))+[A-Za-z]{2,})(?![A-Za-z0-9])/gi;

function addSecretWithSpaceVariant(target: Set<string>, val: unknown): void {
  if (typeof val !== "string" || val.length < 4) return;
  target.add(val);
  if (/\s/.test(val)) {
    const stripped = val.replace(/\s+/g, "");
    if (stripped.length >= 4) {
      target.add(stripped);
    }
  }
}

function collectActiveSecrets(extraSecrets?: string[]): string[] {
  const rawSet = new Set<string>();
  const adminCfg = getDynamicAdminConfig();
  const smtpCfg = getDynamicSmtpAndEmailConfig();

  const staticCandidates = [
    config.teachingPassword,
    config.lmsPassword,
    config.adminLmsPassword,
    config.adminTeachingPassword,
    config.geminiApiKey,
    adminCfg.adminLmsPassword,
    adminCfg.adminTeachingPassword,
  ];
  for (const val of staticCandidates) {
    if (typeof val === "string" && val.length >= 4) {
      rawSet.add(val);
    }
  }

  // Always collect BOTH raw SMTP_PASSWORD and space-stripped SMTP_PASSWORD (e.g. 4x4 Gmail App Password)
  addSecretWithSpaceVariant(rawSet, smtpCfg.rawPassword);
  addSecretWithSpaceVariant(rawSet, smtpCfg.password);
  addSecretWithSpaceVariant(rawSet, process.env.SMTP_PASSWORD);

  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && v.length >= 4 && ENV_SECRET_KEY_RE.test(k)) {
      if (/^SMTP_PASSWORD$/i.test(k)) {
        addSecretWithSpaceVariant(rawSet, v);
      } else {
        rawSet.add(v);
      }
    }
  }

  if (Array.isArray(extraSecrets)) {
    for (const val of extraSecrets) {
      addSecretWithSpaceVariant(rawSet, val);
    }
  }

  const expanded = new Set<string>();
  for (const secret of rawSet) {
    expanded.add(secret);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded && encoded.length >= 4) expanded.add(encoded);
    } catch {
      // ignore URI encode issues
    }
    try {
      const jsonEscaped = JSON.stringify(secret).slice(1, -1);
      if (jsonEscaped && jsonEscaped.length >= 4) expanded.add(jsonEscaped);
    } catch {
      // ignore JSON stringify issues
    }
  }

  // Sort longest first so shorter substrings do not partially mask longer secrets
  return Array.from(expanded).sort((a, b) => b.length - a.length);
}

/**
 * Redacts raw and URL-encoded email addresses so email error logs and audit notes
 * never store or expose raw email addresses.
 */
export function redactEmailAddresses(input: unknown): string {
  const text =
    input === null || input === undefined
      ? ""
      : typeof input === "string"
        ? input
        : input instanceof Error
          ? input.message || String(input)
          : String(input);

  if (!text) return "";

  return text
    .replace(RAW_EMAIL_ADDRESS_RE, "$1[REDACTED_EMAIL]")
    .replace(ENCODED_EMAIL_ADDRESS_RE, "$1[REDACTED_EMAIL]");
}

/**
 * Redacts configured passwords, API keys, auth headers, and token query params
 * from error messages, logs, and API responses.
 */
export function redactSecrets(input: unknown, extraSecrets?: string[]): string {
  let text =
    input === null || input === undefined
      ? ""
      : typeof input === "string"
        ? input
        : input instanceof Error
          ? input.message || String(input)
          : String(input);

  if (!text) return "";

  const secrets = collectActiveSecrets(extraSecrets);
  for (const secret of secrets) {
    if (text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }

  text = text
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/(Authorization\s*:\s*(?:(?:Bearer|Basic)\s+)?)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/(["']?X-CSRF-TOKEN["']?\s*:\s*["']?)[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/(\b(?:const|let|var)\s+csrfToken\s*=\s*["'])[^"']*(["'])/gi, "$1[REDACTED]$2")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[REDACTED_JWT]")
    .replace(/([?&](?:password|passwd|pwd|token|api_?key|access_token|id_token|refresh_token|csrf_token|key|code|code_verifier)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(\b(?:refresh_token|id_token|access_token|code_verifier)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(\bcsrf_token(?:=|%3D))[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/((?:PHPSESSID|\bsession)\s*=\s*)[^;\s"']+/gi, "$1[REDACTED]")
    .replace(
      /("(?:password|pass|smtpPassword|smtpPass|SMTP_PASSWORD|adminLmsPassword|adminTeachingPassword|teachingPassword|lmsPassword|geminiApiKey|apiKey|firebaseApiKey|accessToken|refreshToken|idToken|customToken|authorization|id_token|refresh_token|access_token|csrf_token|csrfToken|x-csrf-token|codeVerifier|code_verifier)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"'
    );

  return text;
}

/**
 * Extracts and redacts a human-safe error string from any thrown value.
 */
export function sanitizeErrorMessage(err: unknown, extraSecrets?: string[]): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return redactSecrets(raw, extraSecrets);
}

/**
 * Extracts and redacts both secrets AND raw email addresses for SMTP/email error logs.
 */
export function sanitizeEmailErrorMessage(err: unknown, extraSecrets?: string[]): string {
  return redactEmailAddresses(sanitizeErrorMessage(err, extraSecrets));
}

