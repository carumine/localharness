/**
 * The host's scanner of text about to leave the machine.
 *
 * It looks for strings, by motive: secrets (the motives of the transcript
 * reasoning record and of the release scanner), code, encoded blobs, the
 * workspace's own identifiers, the profile's blocked terms, network names,
 * paths, email addresses and personal identifiers. It does not understand
 * meaning: a question can still describe a client's business logic in plain
 * words, and that is what the preview the user reads is for.
 *
 * Two outcomes. A secret, code or an encoded blob always blocks: there is no
 * safe placeholder for them, and their presence means the question was not
 * written in the abstract form. Everything else follows the profile: `block`,
 * or `mask` with placeholders (`<IDENT_1>`, `<HOST_1>`) whose table stays on
 * this machine and puts the names back into the answer.
 */

import { secretSpans } from "../reasoningRecord.js";
import { identifierParts, isCommonWord, isDistinctive } from "./vocabulary.js";

export type PrivacyCategory =
  | "secret"
  | "code"
  | "encoded"
  | "identifier"
  | "term"
  | "url"
  | "host"
  | "ip"
  | "path"
  | "email"
  | "personal-id";

/** Categories with no safe placeholder: their finding blocks whatever the profile says. */
export const ALWAYS_BLOCKED: ReadonlySet<PrivacyCategory> = new Set(["secret", "code", "encoded"]);

export interface PrivacyFinding {
  category: PrivacyCategory;
  /** Which rule found it (e.g. "token-shape", "workspace-file", "blocked-term"). */
  motive: string;
  start: number;
  end: number;
  /** The text found. It never leaves the machine: findings are shown locally only. */
  value: string;
}

/** What the scanner knows about the workspace and the profile. */
export interface PrivacyVocabulary {
  /** Names harvested from the workspace: files, folders, classes, modules. Reported only when distinctive. */
  identifiers?: readonly string[];
  /** Terms reported wherever they stand: `privacy.blockedTerms` and the workspace's identity (organisation, authors, remotes). */
  terms?: readonly string[];
  /** Public terms that are never reported (`privacy.allowedTerms`). */
  allowed?: readonly string[];
}

/** Public hosts a question may name: documentation of public technologies. Subdomains included. */
const PUBLIC_HOSTS = [
  "anthropic.com", "claude.com", "apache.org", "spring.io", "oracle.com", "java.com", "openjdk.org", "kotlinlang.org",
  "nodejs.org", "npmjs.com", "python.org", "rust-lang.org", "go.dev", "golang.org", "angular.dev", "angular.io", "react.dev",
  "vuejs.org", "typescriptlang.org", "developer.mozilla.org", "w3.org", "ietf.org", "rfc-editor.org", "kubernetes.io",
  "helm.sh", "docker.com", "postgresql.org", "mysql.com", "mongodb.com", "redis.io", "keycloak.org", "camunda.com",
  "kie.org", "kogito.kie.org", "primeng.org", "openshift.com", "redhat.com", "jenkins.io", "maven.apache.org",
  "gradle.org", "hibernate.org", "quarkus.io", "micronaut.io", "eclipse.org", "jakarta.ee", "owasp.org", "json-schema.org",
  "yaml.org", "opentelemetry.io", "prometheus.io", "grafana.com", "elastic.co", "wikipedia.org", "example.com",
  "example.org", "example.net", "asp.net", "socket.io", "vue.js", "node.js", "next.js", "nuxt.js", "d3.js", "chart.js",
];

const TLDS =
  "com|net|org|io|it|eu|dev|app|cloud|local|lan|internal|intranet|corp|home|localdomain|priv|private|test|example|" +
  "co|uk|de|fr|es|ch|at|nl|be|pt|pl|se|no|dk|fi|ie|us|ca|info|biz|tech|ai|sh|me|xyz|online|site|gov|edu|mil|int";

const PATTERNS: Array<{ category: PrivacyCategory; motive: string; pattern: RegExp }> = [
  { category: "email", motive: "email", pattern: /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu },
  { category: "url", motive: "url", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]+/giu },
  {
    category: "ip",
    motive: "ipv4",
    pattern: /(?<![\d.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?:\/\d{1,2})?(?![\d.])/gu,
  },
  // Five groups or more, or a compressed "::" between groups: never a clock time like 12:30:45.
  { category: "ip", motive: "ipv6", pattern: /(?<![\w:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![\w:])/giu },
  { category: "ip", motive: "ipv6", pattern: /(?<![\w:])(?:[0-9a-f]{1,4}:){1,6}(?::[0-9a-f]{1,4}){1,6}(?![\w:])/giu },
  {
    category: "host",
    motive: "hostname",
    pattern: new RegExp(`(?<![\\p{L}\\p{N}_.@-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS})(?::\\d{2,5})?(?![\\p{L}\\p{N}_-])`, "giu"),
  },
  { category: "path", motive: "windows-path", pattern: /\b[A-Za-z]:\\[^\s"'<>|]+/gu },
  { category: "path", motive: "unc-path", pattern: /\\\\[\w.-]+\\[^\s"'<>|]+/gu },
  { category: "path", motive: "home-path", pattern: /(?<![\w/])~\/[^\s"'<>`)]*/gu },
  { category: "path", motive: "absolute-path", pattern: /(?<![\w/.:~-])\/(?:[\w.@+-]+\/)+[\w.@+-]*/gu },
  { category: "path", motive: "relative-path", pattern: /(?<![\w/.-])(?:\.{1,2}\/)?[\w@+-]+(?:\/[\w.@+-]+)+\.[A-Za-z0-9]{1,8}\b/gu },
  { category: "personal-id", motive: "codice-fiscale", pattern: /\b[A-Z]{6}\d{2}[A-EHLMPRST]\d{2}[A-Z]\d{3}[A-Z]\b/giu },
  { category: "personal-id", motive: "iban", pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/gu },
];

/** Lines that read as source code rather than prose. */
const CODE_LINES: Array<{ motive: string; pattern: RegExp }> = [
  { motive: "import-statement", pattern: /^\s*(?:import\s+(?:static\s+)?[\w.*{}$, ]+(?:\s+from\s+["'][^"']+["'])?\s*;?|package\s+[\w.]+\s*;|#include\s*[<"][^>"]+[>"]|using\s+[\w.]+\s*;|from\s+[\w.]+\s+import\s+[\w*, ]+)\s*$/u },
  { motive: "declaration", pattern: /^\s*(?:(?:public|private|protected|internal|static|final|abstract|export|default|async|open|sealed|data)\s+)*(?:class|interface|enum|record|struct|function|def|fun|func|trait|object)\s+[\w$]+\s*(?:[({<:[]|extends\b|implements\b)/u },
  { motive: "statement", pattern: /[=(][^\n]*;\s*$/u },
  { motive: "block", pattern: /\)\s*(?:\{|=>\s*\{?)\s*$|^\s*\}\s*[;),]?\s*$/u },
  { motive: "arrow-function", pattern: /\([^()\n]*\)\s*=>/u },
  { motive: "method-call", pattern: /\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\([^()\n]*\)/u },
  { motive: "annotation", pattern: /(?:^|\s)@[A-Z]\w*\(/u },
  { motive: "template-placeholder", pattern: /\$\{[^}\n]+\}/u },
  { motive: "sql", pattern: /\b(?:SELECT\s+[^\n]+\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(?:TABLE|INDEX|VIEW))\b/u },
  { motive: "markup", pattern: /<([A-Za-z][\w.:-]*)(?:\s[^<>]*)?>[^<]*<\/\1\s*>|<[A-Za-z][\w.:-]*(?:\s[^<>]*)?\/>/u },
];

const INLINE_CODE = /`([^`\n]+)`/gu;
const CODE_PUNCTUATION = /[(){};=<>[\]]|=>|::/u;
const FENCE = /(```|~~~)[\s\S]*?(?:\1|$)/gu;
const CANDIDATE_BLOB = /[A-Za-z0-9+/_-]{12,}={0,2}/gu;
const HEX_BLOB = /\b[0-9a-fA-F]{32,}\b/gu;

function isPublicHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");
  return PUBLIC_HOSTS.some((known) => lower === known || lower.endsWith(`.${known}`));
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 to bytes without Node's Buffer: core runs in the browser too. */
function fromBase64(text: string): number[] {
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text) {
    const digit = BASE64.indexOf(char);
    if (digit < 0) return [];
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  return bytes;
}

function fromHex(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i + 1 < text.length; i += 2) bytes.push(Number.parseInt(text.slice(i, i + 2), 16));
  return bytes;
}

function printableShare(bytes: readonly number[]): number {
  if (bytes.length === 0) return 0;
  let printable = 0;
  for (const byte of bytes) if ((byte >= 0x20 && byte < 0x7f) || byte === 0x0a || byte === 0x09) printable += 1;
  return printable / bytes.length;
}

/** A token that decodes, as base64 or hex, to readable text: something hidden in an encoding. */
function looksEncoded(token: string): boolean {
  const core = token.replace(/=+$/u, "");
  if (/^[0-9a-fA-F]+$/u.test(core) && core.length % 2 === 0 && core.length >= 12) {
    if (printableShare(fromHex(core)) >= 0.9) return true;
  }
  if (core.length < 12) return false;
  // Plain words and identifiers do not decode to text; an encoding does.
  for (const variant of [core, core.replace(/-/gu, "+").replace(/_/gu, "/")]) {
    if (!/^[A-Za-z0-9+/]+$/u.test(variant)) continue;
    const decoded = fromBase64(variant);
    if (decoded.length >= 8 && printableShare(decoded) >= 0.95 && /[A-Za-z]{3}/u.test(String.fromCharCode(...decoded))) return true;
  }
  return token.endsWith("=") && /\d/u.test(core) && /[A-Za-z]/u.test(core) && core.length >= 16;
}

interface Normalized {
  text: string;
  /** Original index of each normalized character. */
  map: number[];
}

function normalize(text: string): Normalized {
  let out = "";
  const map: number[] = [];
  let index = 0;
  for (const char of text) {
    if (/[\p{L}\p{N}]/u.test(char)) {
      // Accents do not hide a name: "Zéphyr" is "zephyr".
      for (const lower of char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()) {
        out += lower;
        map.push(index);
      }
    }
    index += char.length;
  }
  return { text: out, map };
}

const isAlnum = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isUpper = (char: string | undefined) => char !== undefined && /\p{Lu}/u.test(char);
const isLower = (char: string | undefined) => char !== undefined && /\p{Ll}/u.test(char);
const isDigit = (char: string | undefined) => char !== undefined && /\p{N}/u.test(char);

/** A match starts and ends on a word, camel or letter/digit boundary of the original text. */
function onBoundaries(text: string, start: number, end: number): boolean {
  const before = text[start - 1];
  const first = text[start];
  const last = text[end - 1];
  const after = text[end];
  const left =
    start === 0 || !isAlnum(before) || (isLower(before) && isUpper(first)) || isDigit(before) !== isDigit(first);
  const right =
    end >= text.length ||
    !isAlnum(after) ||
    (isLower(last) && isUpper(after)) ||
    (isUpper(last) && isUpper(after) && isLower(text[end + 1])) ||
    isDigit(last) !== isDigit(after) ||
    // An English inflection ("Zephyrs", "acmebanking") is still the name. Not
    // any short tail: "accessible" is not "accessi" plus a suffix.
    /^(?:s|es|ed|er|ers|ing|'s)(?![\p{L}\p{N}])/u.test(text.slice(end, end + 5));
  return left && right;
}

/** The separators inside a match: short, on one line. Spaces only where `spaced` allows them. */
function acceptableGaps(segment: string, spaced: boolean): boolean {
  if (segment.includes("\n")) return false;
  for (const gap of segment.match(/[^\p{L}\p{N}]+/gu) ?? []) {
    if (gap.length > 3) return false;
    if (!spaced && /\s/u.test(gap)) return false;
  }
  return true;
}

function findVocabulary(
  text: string,
  normalized: Normalized,
  word: string,
  category: PrivacyCategory,
  motive: string,
  spaced: boolean,
): PrivacyFinding[] {
  const needle = normalize(word).text;
  if (needle.length < 2) return [];
  const found: PrivacyFinding[] = [];
  let from = 0;
  for (;;) {
    const at = normalized.text.indexOf(needle, from);
    if (at < 0) break;
    from = at + 1;
    const start = normalized.map[at]!;
    const lastIndex = normalized.map[at + needle.length - 1]!;
    const end = lastIndex + (text.codePointAt(lastIndex)! > 0xffff ? 2 : 1);
    const segment = text.slice(start, end);
    if (!onBoundaries(text, start, end) || !acceptableGaps(segment, spaced)) continue;
    found.push({ category, motive, start, end, value: segment });
  }
  return found;
}

function codeFindings(text: string): PrivacyFinding[] {
  const found: PrivacyFinding[] = [];
  for (const match of text.matchAll(FENCE)) {
    found.push({ category: "code", motive: "code-fence", start: match.index!, end: match.index! + match[0].length, value: match[0] });
  }
  for (const match of text.matchAll(INLINE_CODE)) {
    if (CODE_PUNCTUATION.test(match[1]!)) {
      found.push({ category: "code", motive: "inline-code", start: match.index!, end: match.index! + match[0].length, value: match[0] });
    }
  }
  let offset = 0;
  for (const line of text.split("\n")) {
    for (const { motive, pattern } of CODE_LINES) {
      if (pattern.test(line)) {
        found.push({ category: "code", motive, start: offset, end: offset + line.length, value: line });
        break;
      }
    }
    offset += line.length + 1;
  }
  return found;
}

function encodedFindings(text: string): PrivacyFinding[] {
  const found: PrivacyFinding[] = [];
  for (const match of text.matchAll(CANDIDATE_BLOB)) {
    if (looksEncoded(match[0])) {
      found.push({ category: "encoded", motive: "encoded-text", start: match.index!, end: match.index! + match[0].length, value: match[0] });
    }
  }
  for (const match of text.matchAll(HEX_BLOB)) {
    found.push({ category: "encoded", motive: "opaque-hex", start: match.index!, end: match.index! + match[0].length, value: match[0] });
  }
  return found;
}

/** Every finding in `text`, overlaps removed (the earlier, then the longer, then the stricter wins). */
export function scanForLeaks(text: string, vocabulary: PrivacyVocabulary = {}): PrivacyFinding[] {
  const allowed = new Set((vocabulary.allowed ?? []).map((term) => term.toLowerCase()));
  const raw: PrivacyFinding[] = [];
  for (const span of secretSpans(text)) {
    raw.push({ category: "secret", motive: span.motive, start: span.start, end: span.end, value: text.slice(span.start, span.end) });
  }
  raw.push(...codeFindings(text), ...encodedFindings(text));
  for (const { category, motive, pattern } of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = match[0];
      if (category === "host" && isPublicHost(value)) continue;
      if (category === "url") {
        let host = "";
        try {
          host = new URL(value).host;
        } catch {
          host = "";
        }
        if (host !== "" && isPublicHost(host) && !/@/u.test(value.split("/")[2] ?? "")) continue;
      }
      if (allowed.has(value.toLowerCase())) continue;
      raw.push({ category, motive, start: match.index!, end: match.index! + value.length, value });
    }
  }
  const normalized = normalize(text);
  for (const term of vocabulary.terms ?? []) {
    if (allowed.has(term.toLowerCase())) continue;
    raw.push(...findVocabulary(text, normalized, term, "term", "blocked-term", true));
  }
  const seenParts = new Set<string>();
  for (const name of vocabulary.identifiers ?? []) {
    if (allowed.has(name.toLowerCase()) || normalize(name).text.length < 4) continue;
    const parts = identifierParts(name);
    if (!isDistinctive(name, allowed)) continue;
    // A single private word needs whole-word evidence; a compound may be spelled apart.
    raw.push(...findVocabulary(text, normalized, name, "identifier", "workspace-identifier", parts.length > 1));
    // The private word of a compound is reported on its own too ("the Nostro module").
    if (parts.length > 1) {
      for (const part of parts) {
        const key = part.toLowerCase();
        if (part.length < 4 || seenParts.has(key) || isCommonWord(part, allowed)) continue;
        seenParts.add(key);
        raw.push(...findVocabulary(text, normalized, part, "identifier", "workspace-identifier-part", false));
      }
    }
  }
  return dropOverlaps(raw);
}

const PRIORITY: Record<PrivacyCategory, number> = {
  secret: 0,
  code: 1,
  encoded: 2,
  "personal-id": 3,
  email: 4,
  url: 5,
  ip: 6,
  path: 7,
  host: 8,
  term: 9,
  identifier: 10,
};

function dropOverlaps(findings: PrivacyFinding[]): PrivacyFinding[] {
  // Blocking findings are kept even when they overlap others: they decide the outcome.
  const sorted = [...findings].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start) || PRIORITY[a.category] - PRIORITY[b.category],
  );
  const kept: PrivacyFinding[] = [];
  let reach = -1;
  for (const finding of sorted) {
    if (finding.start >= reach) {
      kept.push(finding);
      reach = finding.end;
    } else if (ALWAYS_BLOCKED.has(finding.category) && !kept.some((k) => ALWAYS_BLOCKED.has(k.category) && k.start <= finding.start && k.end >= finding.end)) {
      kept.push(finding);
    }
  }
  return kept;
}

export interface PlaceholderEntry {
  placeholder: string;
  value: string;
  category: PrivacyCategory;
}

export interface ProtectedText {
  /** `clean`: nothing found; `masked`: placeholders in place; `blocked`: nothing may be sent. */
  status: "clean" | "masked" | "blocked";
  /** The text that may leave the machine (empty when blocked). */
  text: string;
  /** Placeholder to original value; stays on this machine. */
  table: PlaceholderEntry[];
  findings: PrivacyFinding[];
  /** The findings that blocked, when blocked. */
  blocking: PrivacyFinding[];
}

const LABELS: Record<PrivacyCategory, string> = {
  secret: "SECRET",
  code: "CODE",
  encoded: "BLOB",
  identifier: "IDENT",
  term: "NAME",
  url: "URL",
  host: "HOST",
  ip: "IP",
  path: "PATH",
  email: "EMAIL",
  "personal-id": "PERSONAL",
};

/** Placeholders the host writes; they are never findings themselves. */
export const PLACEHOLDER = /<(?:IDENT|NAME|URL|HOST|IP|PATH|EMAIL|PERSONAL)_\d+>/gu;

/**
 * Scan and apply the profile's rule. Masking is checked once more on its own
 * output: if anything is still found, the text is blocked rather than sent.
 */
export function protectOutgoing(
  text: string,
  vocabulary: PrivacyVocabulary,
  onFinding: "block" | "mask",
): ProtectedText {
  const findings = scanForLeaks(text, vocabulary);
  if (findings.length === 0) return { status: "clean", text, table: [], findings, blocking: [] };
  const blocking = findings.filter((finding) => onFinding === "block" || ALWAYS_BLOCKED.has(finding.category));
  if (blocking.length > 0) return { status: "blocked", text: "", table: [], findings, blocking };

  const table: PlaceholderEntry[] = [];
  const byValue = new Map<string, string>();
  const counters = new Map<string, number>();
  let masked = "";
  let cursor = 0;
  for (const finding of findings) {
    const key = `${finding.category}:${normalize(finding.value).text || finding.value}`;
    let placeholder = byValue.get(key);
    if (placeholder === undefined) {
      const label = LABELS[finding.category];
      const n = (counters.get(label) ?? 0) + 1;
      counters.set(label, n);
      placeholder = `<${label}_${n}>`;
      byValue.set(key, placeholder);
      table.push({ placeholder, value: finding.value, category: finding.category });
    }
    masked += text.slice(cursor, finding.start) + placeholder;
    cursor = finding.end;
  }
  masked += text.slice(cursor);
  const residual = scanForLeaks(masked.replace(PLACEHOLDER, "x"), vocabulary);
  if (residual.length > 0) {
    return {
      status: "blocked",
      text: "",
      table: [],
      findings,
      blocking: residual.map((finding) => ({ ...finding, motive: `${finding.motive} (left after masking)` })),
    };
  }
  return { status: "masked", text: masked, table, findings, blocking: [] };
}

/** Put the original names back into an answer that refers to the placeholders. */
export function restorePlaceholders(text: string, table: readonly PlaceholderEntry[]): string {
  if (table.length === 0) return text;
  const values = new Map(table.map((entry) => [entry.placeholder, entry.value]));
  return text.replace(PLACEHOLDER, (placeholder) => values.get(placeholder) ?? placeholder);
}

/** A count per category, for audits and previews: never the values. */
export function findingSummary(findings: readonly PrivacyFinding[]): Record<string, number> {
  const summary: Record<string, number> = {};
  for (const finding of findings) summary[finding.category] = (summary[finding.category] ?? 0) + 1;
  return summary;
}

export { identifierParts, isCommonWord, isDistinctive };
