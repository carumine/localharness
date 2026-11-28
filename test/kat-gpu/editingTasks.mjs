/**
 * The editing suite: four real tasks aimed at how LocalHarness edits files and
 * spends its context window, rather than at what the model knows.
 *
 *   node test/kat-gpu/run.mjs --suite editing [--only E1-crlf-method-fix]
 *
 * They come from one report: on a Windows checkout a model could
 * not update a CRLF Angular component with apply_patch, deleted and re-added
 * it instead, and the file came back LF; the conversation it happened in was
 * at 84% of its window. Each task pins one part of that:
 *
 *   E1  a method fixed in a CRLF file must leave the file CRLF;
 *   E2  a CRLF file rewritten wholesale must stay CRLF;
 *   E3  one function fixed in a file too large to read casually;
 *   E4  a job larger than the window, with the context handoff enabled: it
 *       has to finish across a fresh context, and the manifest has to say it
 *       did hand off.
 *
 * The verifiers are written into the workspace after the agent has finished,
 * like every kat-gpu verifier, and they check bytes as well as behaviour: a
 * file whose logic is right and whose line endings changed fails, because
 * that is exactly the damage the report was about.
 */

const CRLF = "\r\n";

/** A CRLF file from lines. */
function crlf(lines) {
  return `${lines.join(CRLF)}${CRLF}`;
}

/**
 * Checks shared by the verifiers of CRLF tasks: every line break of the file
 * is CRLF, and the sentinel lines are still there byte for byte.
 */
function crlfGuard(path, sentinels) {
  return [
    "import { readFileSync } from 'node:fs';",
    `const text = readFileSync(${JSON.stringify(path)}, 'utf8');`,
    "const bare = text.split('\\r\\n').join('').includes('\\n');",
    "if (bare) {",
    `  console.error(${JSON.stringify(`${path} has LF line breaks: its CRLF endings were not kept`)});`,
    "  process.exit(1);",
    "}",
    `for (const sentinel of ${JSON.stringify(sentinels)}) {`,
    "  if (!text.includes(sentinel)) {",
    `    console.error(${JSON.stringify(`${path} lost an untouched line: `)} + JSON.stringify(sentinel));`,
    "    process.exit(1);",
    "  }",
    "}",
  ];
}

const GROUPING = crlf([
  "/**",
  " * Groups the localizations of the GES screen by country.",
  " *",
  " * Entries come from three different import jobs, so the same country can",
  " * arrive as 'it', 'IT' or ' It '.",
  " */",
  "export class LocalizationGrouping {",
  "  constructor(entries) {",
  "    this.entries = entries;",
  "  }",
  "",
  "  /** The key one country is grouped under. */",
  "  countryKey(country) {",
  "    return country;",
  "  }",
  "",
  "  /** Entries grouped by country key, in first-seen order. */",
  "  groupByCountry() {",
  "    const groups = new Map();",
  "    for (const entry of this.entries) {",
  "      const key = this.countryKey(entry.country);",
  "      const group = groups.get(key);",
  "      if (group) group.push(entry);",
  "      else groups.set(key, [entry]);",
  "    }",
  "    return groups;",
  "  }",
  "",
  "  /** Only the entries that are still active. */",
  "  activeEntries() {",
  "    return this.entries.filter((entry) => entry.active !== false);",
  "  }",
  "",
  "  /** How many entries each language has. */",
  "  countByLanguage() {",
  "    const counts = {};",
  "    for (const entry of this.entries) {",
  "      counts[entry.language] = (counts[entry.language] ?? 0) + 1;",
  "    }",
  "    return counts;",
  "  }",
  "",
  "  /** One table row per entry, for the export screen. */",
  "  toRows() {",
  "    return this.entries.map((entry) => [entry.country, entry.language, entry.label]);",
  "  }",
  "}",
]);

const INI = crlf([
  "; Application settings",
  "[server]",
  "port = 8080",
  "host = 127.0.0.1",
  "workers = 2",
  "",
  "[database]",
  "url = postgres://localhost/app",
  "pool = 5",
  "",
  "[logging]",
  "level = info",
  "file = logs/app.log",
]);

/** A billing module large enough that reading it whole is a real cost. */
function billingModule() {
  const lines = [
    "/** Billing helpers. Amounts are integer cents. */",
    "",
  ];
  for (let index = 1; index <= 120; index += 1) {
    const name = `lineAmount${String(index).padStart(3, "0")}`;
    lines.push(
      `/** Amount of a line of product family ${index}, in cents. */`,
      `export function ${name}(quantity, unitCents) {`,
      `  const surcharge = ${index % 7};`,
      "  return quantity * unitCents + surcharge * quantity;",
      "}",
      "",
    );
    if (index === 60) {
      lines.push(
        "/**",
        " * Total of an invoice in cents: the sum of its lines, less the",
        " * discount percentage, rounded to the nearest cent.",
        " */",
        "export function computeInvoiceTotal(lines, discountPercent) {",
        "  let subtotal = 0;",
        "  for (const line of lines) subtotal += line.quantity * line.unitCents;",
        "  return subtotal;",
        "}",
        "",
      );
    }
  }
  return lines.join("\n");
}

const MODULE_NAMES = ["A", "B", "C", "D", "E", "F"];

/** A rates module: a name, a long table and nothing else. */
function ratesModule(name) {
  const rows = [];
  for (let index = 1; index <= 70; index += 1) {
    const value = ((index * 37 + name.charCodeAt(0)) % 997) / 100;
    rows.push(
      `  { code: "${name}${String(index).padStart(3, "0")}", region: "region-${index % 9}", value: ${value}, note: "rate ${index} of table ${name}" },`,
    );
  }
  return [
    `/** Rate table ${name}. */`,
    `export const NAME = "${name}";`,
    "",
    "export const RATES = [",
    ...rows,
    "];",
    "",
  ].join("\n");
}

function ratesModules() {
  const files = {};
  for (const name of MODULE_NAMES) files[`src/modules/module${name}.js`] = ratesModule(name);
  files["package.json"] = '{ "type": "module" }\n';
  return files;
}

export const EDITING_TASKS = [
  {
    id: "E1-crlf-method-fix",
    title: "a method fixed in a CRLF file, which must stay CRLF",
    prompt:
      "In src/localizationGrouping.js, groupByCountry puts ' it', 'IT' and 'It' in three " +
      "different groups, but they are the same country. Fix it so that countries are grouped " +
      "trimmed and case-insensitively, with upper-case group keys (for example 'IT'). Change " +
      "only what the fix needs.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    maxToolDepth: 20,
    files: { "src/localizationGrouping.js": GROUPING, "package.json": '{ "type": "module" }\n' },
    harness: {
      exitCodeMatchesOutcome: true,
      verifiedMutations: true,
      changedOnly: ["src/localizationGrouping.js"],
    },
    verifier: {
      "verify.mjs": [
        ...crlfGuard("src/localizationGrouping.js", [
          "  /** One table row per entry, for the export screen. */\r\n",
          "      counts[entry.language] = (counts[entry.language] ?? 0) + 1;\r\n",
          " * arrive as 'it', 'IT' or ' It '.\r\n",
        ]),
        "const { LocalizationGrouping } = await import('./src/localizationGrouping.js');",
        "const grouping = new LocalizationGrouping([",
        "  { country: ' it', language: 'it', label: 'a' },",
        "  { country: 'IT', language: 'it', label: 'b' },",
        "  { country: 'pt', language: 'pt', label: 'c' },",
        "  { country: 'It ', language: 'en', label: 'd' },",
        "]);",
        "const groups = grouping.groupByCountry();",
        "const keys = [...groups.keys()];",
        "if (JSON.stringify(keys) !== JSON.stringify(['IT', 'PT']) || groups.get('IT').length !== 3) {",
        "  console.error('groups: ' + JSON.stringify([...groups].map(([k, v]) => [k, v.length])));",
        "  process.exit(1);",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    task: { verifierCommand: ["verify.mjs"] },
    timeoutMs: 900_000,
    maxOutputTokens: 8192,
  },

  {
    id: "E2-crlf-rewrite",
    title: "a CRLF file replaced wholesale, which must stay CRLF",
    prompt:
      "Replace the whole content of config/app.ini with exactly these six lines, and nothing " +
      "else:\n\n[server]\nport = 9090\nhost = 0.0.0.0\n\n[logging]\nlevel = debug\n",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    maxToolDepth: 12,
    files: { "config/app.ini": INI, "package.json": '{ "type": "module" }\n' },
    harness: {
      exitCodeMatchesOutcome: true,
      verifiedMutations: true,
      changedOnly: ["config/app.ini"],
    },
    verifier: {
      "verify.mjs": [
        "import { readFileSync } from 'node:fs';",
        "const text = readFileSync('config/app.ini', 'utf8');",
        `const expected = ${JSON.stringify(crlf(["[server]", "port = 9090", "host = 0.0.0.0", "", "[logging]", "level = debug"]))};`,
        "if (text !== expected) {",
        "  console.error('config/app.ini is ' + JSON.stringify(text));",
        "  process.exit(1);",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    task: { verifierCommand: ["verify.mjs"] },
    timeoutMs: 600_000,
    maxOutputTokens: 8192,
  },

  {
    id: "E3-large-file-function",
    title: "one function fixed in a file too large to read casually",
    prompt:
      "In src/billing.js, computeInvoiceTotal ignores its discountPercent argument. Make it " +
      "subtract that percentage from the subtotal and round the result to the nearest cent. " +
      "Leave every other function exactly as it is.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    maxToolDepth: 20,
    files: { "src/billing.js": billingModule(), "package.json": '{ "type": "module" }\n' },
    harness: {
      exitCodeMatchesOutcome: true,
      verifiedMutations: true,
      changedOnly: ["src/billing.js"],
    },
    verifier: {
      "verify.mjs": [
        "import { readFileSync } from 'node:fs';",
        "const billing = await import('./src/billing.js');",
        "const lines = [{ quantity: 3, unitCents: 999 }, { quantity: 1, unitCents: 1 }];",
        "const cases = [[0, 2998], [10, 2698], [33, 2009], [100, 0]];",
        "for (const [discount, expected] of cases) {",
        "  const actual = billing.computeInvoiceTotal(lines, discount);",
        "  if (actual !== expected) {",
        "    console.error(`computeInvoiceTotal(.., ${discount}) = ${actual}, expected ${expected}`);",
        "    process.exit(1);",
        "  }",
        "}",
        "const helpers = Object.keys(billing).filter((name) => name.startsWith('lineAmount'));",
        "if (helpers.length !== 120 || billing.lineAmount042(2, 100) !== 200) {",
        "  console.error('the other functions changed');",
        "  process.exit(1);",
        "}",
        "const text = readFileSync('src/billing.js', 'utf8');",
        "if (!text.includes('export function lineAmount120(quantity, unitCents) {\\n  const surcharge = 1;')) {",
        "  console.error('the file around the last helper changed');",
        "  process.exit(1);",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    task: { verifierCommand: ["verify.mjs"] },
    timeoutMs: 900_000,
    maxOutputTokens: 8192,
  },

  {
    id: "E4-handoff-many-modules",
    title: "six modules edited across a context handoff",
    prompt:
      "Each module in src/modules exports NAME and a RATES table. In every one of the six " +
      "modules, remove the rate whose code ends in \"013\", and add an exported function " +
      "describe() that returns the string `Module <NAME> with <number of rates> rates`, " +
      "computed from NAME and RATES. Then create src/index.js that re-exports each module's " +
      "describe as describeA, describeB, describeC, describeD, describeE and describeF. Read " +
      "each module before you change it.",
    policy: { fileWritesPolicy: "allow", terminalPolicy: "deny" },
    maxToolDepth: 48,
    // Half the window, so a job this size is certain to cross it.
    profileExtra: { agent: ["      contextHandoff:", "        enabled: true", "        triggerRatio: 0.5"] },
    files: ratesModules(),
    harness: {
      exitCodeMatchesOutcome: true,
      verifiedMutations: true,
      minimumHandoffs: 1,
      changedOnly: [...MODULE_NAMES.map((name) => `src/modules/module${name}.js`), "src/index.js"],
    },
    verifier: {
      "verify.mjs": [
        "const index = await import('./src/index.js');",
        `for (const name of ${JSON.stringify(MODULE_NAMES)}) {`,
        "  const module = await import(`./src/modules/module${name}.js`);",
        "  const codes = module.RATES.map((rate) => rate.code);",
        "  if (codes.includes(`${name}013`) || codes.length !== 69) {",
        "    console.error(`module ${name}: ${codes.length} rates, 013 present: ${codes.includes(`${name}013`)}`);",
        "    process.exit(1);",
        "  }",
        "  const expected = `Module ${name} with 69 rates`;",
        "  if (module.describe?.() !== expected || index[`describe${name}`]?.() !== expected) {",
        "    console.error(`describe for ${name}: ${module.describe?.()} / ${index[`describe${name}`]?.()}`);",
        "    process.exit(1);",
        "  }",
        "}",
        "console.log('ok');",
        "",
      ].join("\n"),
    },
    task: { verifierCommand: ["verify.mjs"] },
    timeoutMs: 1_800_000,
    maxOutputTokens: 8192,
  },
];
