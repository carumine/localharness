/**
 * Syntax colouring for code blocks, as tokens rather than markup.
 *
 * Deliberately a small lexer and not a grammar engine: a code block in a chat is
 * read, copied and pasted, and what helps the reading is telling comments,
 * strings, keywords and names apart — not a parse that would need a library the
 * size of the page. Every language shares one scanner configured by a table;
 * the three that are not token-shaped (markup, CSS, diff) have their own.
 *
 * The output is a flat list of `{ kind, text }` whose texts concatenate back to
 * the input exactly. That is the contract the tests hold it to, and the reason
 * the renderer can build spans from it without ever losing a character: the
 * worst a wrong guess can do is colour something the wrong colour.
 */

export type TokenKind =
  | "plain"
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "type"
  | "builtin"
  | "function"
  | "property"
  | "variable"
  | "operator"
  | "tag"
  | "attr"
  | "meta"
  | "inserted"
  | "deleted";

export interface Token {
  kind: TokenKind;
  text: string;
}

/** Past this size a block is shown plain: colour is not worth a slow page. */
export const MAX_HIGHLIGHT_CHARS = 60_000;

interface LanguageSpec {
  keywords: ReadonlySet<string>;
  types?: ReadonlySet<string>;
  builtins?: ReadonlySet<string>;
  lineComments?: readonly string[];
  blockComments?: ReadonlyArray<readonly [string, string]>;
  quotes: readonly string[];
  /** Python's `"""` and `'''`. */
  tripleQuotes?: boolean;
  /** Sigil variables: `$name` and `${name}` in shells, PHP and PowerShell. */
  sigilVariables?: boolean;
  /** Keywords compared without case, as SQL and PowerShell do. */
  caseInsensitive?: boolean;
  /** `@name` is an annotation or decorator. */
  annotations?: boolean;
  /** `Verb-Noun` names are commands (PowerShell). */
  dashedCommands?: boolean;
  /** A capitalised identifier is taken for a type. */
  capitalisedTypes?: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean));

const C_FAMILY_COMMENTS = {
  lineComments: ["//"],
  blockComments: [["/*", "*/"]] as ReadonlyArray<readonly [string, string]>,
};

const JS_KEYWORDS =
  "break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield async await get set as";

const LANGUAGES: Record<string, LanguageSpec> = {
  javascript: {
    ...C_FAMILY_COMMENTS,
    keywords: words(`${JS_KEYWORDS} true false null undefined NaN Infinity`),
    builtins: words(
      "console window document globalThis process require module exports Math JSON Promise Object Array String Number Boolean Map Set WeakMap Symbol Date RegExp Error fetch setTimeout setInterval clearTimeout",
    ),
    quotes: ['"', "'", "`"],
    capitalisedTypes: true,
    annotations: true,
  },
  typescript: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      `${JS_KEYWORDS} true false null undefined interface type enum implements private protected public readonly declare namespace abstract keyof infer is satisfies unique`,
    ),
    types: words("string number boolean any unknown never void object bigint symbol Record Partial Readonly Promise Array"),
    builtins: words("console window document globalThis process require Math JSON Object Map Set Date Error fetch"),
    quotes: ['"', "'", "`"],
    capitalisedTypes: true,
    annotations: true,
  },
  python: {
    lineComments: ["#"],
    keywords: words(
      "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self",
    ),
    builtins: words(
      "print len range enumerate zip map filter sorted sum min max abs open int float str list dict set tuple bool type isinstance super object Exception ValueError KeyError TypeError input round any all repr",
    ),
    quotes: ['"', "'"],
    tripleQuotes: true,
    annotations: true,
    capitalisedTypes: true,
  },
  java: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized this throw throws transient try volatile while var record sealed permits yield true false null",
    ),
    types: words("boolean byte char double float int long short void String Integer Long Double Boolean List Map Set Optional Object"),
    quotes: ['"', "'"],
    annotations: true,
    capitalisedTypes: true,
  },
  kotlin: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "as break class continue do else false for fun if in interface is null object package return super this throw true try typealias val var when while by catch constructor data enum finally import init inline internal lateinit open override private protected public sealed suspend companion",
    ),
    types: words("Int Long Double Float Boolean String Char Unit Any List Map Set"),
    quotes: ['"', "'"],
    annotations: true,
    capitalisedTypes: true,
  },
  c: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while NULL true false #include #define #ifdef #ifndef #endif #pragma",
    ),
    types: words("char double float int long short signed unsigned void size_t bool uint8_t uint16_t uint32_t uint64_t int32_t int64_t FILE"),
    builtins: words("printf scanf malloc free memcpy memset strlen strcpy fopen fclose"),
    quotes: ['"', "'"],
  },
  cpp: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "alignas auto break case catch class const constexpr continue default delete do else enum explicit export extern for friend goto if inline mutable namespace new noexcept nullptr operator private protected public return sizeof static static_cast struct switch template this throw try typedef typename union using virtual volatile while true false override final #include #define #pragma",
    ),
    types: words("bool char double float int long short signed unsigned void size_t string vector map set unique_ptr shared_ptr std"),
    quotes: ['"', "'"],
    capitalisedTypes: true,
  },
  csharp: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern false finally fixed for foreach goto if implicit in interface internal is lock namespace new null operator out override params private protected public readonly record ref return sealed sizeof static struct switch this throw true try typeof unchecked unsafe using var virtual void volatile while get set init",
    ),
    types: words("bool byte char decimal double float int long object sbyte short string uint ulong ushort Task List Dictionary"),
    quotes: ['"', "'"],
    capitalisedTypes: true,
  },
  go: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota",
    ),
    types: words("bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any"),
    builtins: words("append cap close copy delete len make new panic print println recover fmt"),
    quotes: ['"', "'", "`"],
  },
  rust: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while",
    ),
    types: words("bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box"),
    builtins: words("println print format vec panic assert assert_eq Some None Ok Err"),
    quotes: ['"'],
    capitalisedTypes: true,
  },
  php: {
    lineComments: ["//", "#"],
    blockComments: [["/*", "*/"]],
    keywords: words(
      "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield true false null",
    ),
    quotes: ['"', "'"],
    sigilVariables: true,
    capitalisedTypes: true,
  },
  ruby: {
    lineComments: ["#"],
    keywords: words(
      "alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_accessor attr_reader puts",
    ),
    quotes: ['"', "'"],
    capitalisedTypes: true,
  },
  swift: {
    ...C_FAMILY_COMMENTS,
    keywords: words(
      "associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as catch false is nil super self Self throw throws true try async await",
    ),
    types: words("Int Double Float Bool String Character Array Dictionary Set Optional"),
    quotes: ['"'],
    annotations: true,
    capitalisedTypes: true,
  },
  lua: {
    lineComments: ["--"],
    blockComments: [["--[[", "]]"]],
    keywords: words("and break do else elseif end false for function goto if in local nil not or repeat return then true until while"),
    builtins: words("print pairs ipairs require table string math tostring tonumber type"),
    quotes: ['"', "'"],
  },
  bash: {
    lineComments: ["#"],
    keywords: words(
      "if then else elif fi for while until do done case esac function in select return break continue local export readonly declare set unset shift source trap exit time",
    ),
    builtins: words(
      "echo printf cd ls cat grep sed awk find xargs curl wget ssh scp sudo docker git npm npx node python3 pip chmod chown mkdir rm cp mv tar test read eval exec kill systemctl journalctl tail head sort uniq tee",
    ),
    quotes: ['"', "'"],
    sigilVariables: true,
  },
  powershell: {
    lineComments: ["#"],
    blockComments: [["<#", "#>"]],
    keywords: words(
      "begin break catch class continue data do dynamicparam else elseif end exit filter finally for foreach from function if in param process return switch throw trap try until using var while $true $false $null",
    ),
    quotes: ['"', "'"],
    sigilVariables: true,
    caseInsensitive: true,
    dashedCommands: true,
  },
  sql: {
    lineComments: ["--"],
    blockComments: [["/*", "*/"]],
    keywords: words(
      "select from where and or not insert into values update set delete create table drop alter add column index view join inner left right outer full on group by order having limit offset as distinct union all case when then else end is null like in between exists primary key foreign references default unique check constraint returning with asc desc begin commit rollback transaction if",
    ),
    types: words("int integer bigint smallint serial varchar char text boolean bool date timestamp timestamptz numeric decimal real float double json jsonb uuid blob"),
    builtins: words("count sum avg min max coalesce now lower upper substring length cast"),
    quotes: ["'", '"'],
    caseInsensitive: true,
  },
  json: {
    keywords: words("true false null"),
    quotes: ['"'],
  },
  yaml: {
    lineComments: ["#"],
    keywords: words("true false null yes no on off True False Null"),
    quotes: ['"', "'"],
  },
  toml: {
    lineComments: ["#", ";"],
    keywords: words("true false"),
    quotes: ['"', "'"],
  },
  dockerfile: {
    lineComments: ["#"],
    keywords: words("FROM RUN CMD LABEL EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL AS"),
    quotes: ['"', "'"],
    sigilVariables: true,
  },
};

const ALIASES: Record<string, string> = {
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  py: "python", python3: "python", py3: "python",
  kt: "kotlin", kts: "kotlin",
  h: "c", cc: "cpp", "c++": "cpp", hpp: "cpp", cxx: "cpp", hh: "cpp",
  cs: "csharp", "c#": "csharp",
  golang: "go",
  rs: "rust",
  rb: "ruby",
  sh: "bash", shell: "bash", zsh: "bash", console: "bash", terminal: "bash", shellscript: "bash",
  ps: "powershell", ps1: "powershell", pwsh: "powershell", psm1: "powershell",
  mysql: "sql", postgres: "sql", postgresql: "sql", sqlite: "sql", plsql: "sql", tsql: "sql",
  jsonc: "json", json5: "json", jsonl: "json",
  yml: "yaml",
  ini: "toml", conf: "toml", cfg: "toml", properties: "toml", env: "toml", dotenv: "toml",
  docker: "dockerfile", containerfile: "dockerfile",
  html: "markup", htm: "markup", xml: "markup", svg: "markup", vue: "markup", xhtml: "markup", svelte: "markup",
  css: "css", scss: "css", less: "css", sass: "css",
  diff: "diff", patch: "diff",
};

/** The canonical name of a fence's language, or "" when it is not one this knows. */
export function languageOf(fenceLanguage: string): string {
  const key = fenceLanguage.trim().toLowerCase();
  if (key in LANGUAGES || key === "markup" || key === "css" || key === "diff") return key;
  return ALIASES[key] ?? "";
}

/** Tokenise one code block. Unknown languages come back as a single plain token. */
export function highlight(code: string, fenceLanguage: string): Token[] {
  const language = languageOf(fenceLanguage);
  if (code === "") return [];
  if (language === "" || code.length > MAX_HIGHLIGHT_CHARS) return [{ kind: "plain", text: code }];
  if (language === "markup") return lexMarkup(code);
  if (language === "css") return lexCss(code);
  if (language === "diff") return lexDiff(code);
  const spec = LANGUAGES[language]!;
  const tokens = lexGeneric(code, spec);
  return language === "json" || language === "yaml" || language === "toml"
    ? markKeys(tokens, language)
    : tokens;
}

class TokenList {
  readonly tokens: Token[] = [];

  push(kind: TokenKind, text: string): void {
    if (text === "") return;
    const last = this.tokens[this.tokens.length - 1];
    if (last && last.kind === kind) last.text += text;
    else this.tokens.push({ kind, text });
  }
}

const IDENTIFIER = /[A-Za-z_À-￿][\wÀ-￿]*/y;
const NUMBER = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?)[a-zA-Z]*/y;
const OPERATOR = /[+\-*/%=!<>&|^~?:]+/y;

function lexGeneric(code: string, spec: LanguageSpec): Token[] {
  const out = new TokenList();
  const keywordOf = (word: string): boolean =>
    spec.keywords.has(spec.caseInsensitive ? word.toLowerCase() : word) ||
    (spec.caseInsensitive === true && spec.keywords.has(word));
  let index = 0;
  outer: while (index < code.length) {
    const character = code[index]!;

    for (const [open, close] of spec.blockComments ?? []) {
      if (code.startsWith(open, index)) {
        const end = code.indexOf(close, index + open.length);
        const stop = end < 0 ? code.length : end + close.length;
        out.push("comment", code.slice(index, stop));
        index = stop;
        continue outer;
      }
    }
    for (const marker of spec.lineComments ?? []) {
      // `#` opens a comment only at a word boundary: in a shell `a#b` is a
      // word and `${#array}` is a length, neither a comment.
      if (
        code.startsWith(marker, index) &&
        (marker !== "#" || index === 0 || /[\s;(]/.test(code[index - 1]!)) &&
        !(marker === "#" && code[index - 1] === "$")
      ) {
        const end = code.indexOf("\n", index);
        const stop = end < 0 ? code.length : end;
        out.push("comment", code.slice(index, stop));
        index = stop;
        continue outer;
      }
    }

    if (spec.tripleQuotes && (code.startsWith('"""', index) || code.startsWith("'''", index))) {
      const quote = code.slice(index, index + 3);
      const end = code.indexOf(quote, index + 3);
      const stop = end < 0 ? code.length : end + 3;
      out.push("string", code.slice(index, stop));
      index = stop;
      continue;
    }

    if (spec.quotes.includes(character)) {
      const stop = scanString(code, index, character);
      out.push("string", code.slice(index, stop));
      index = stop;
      continue;
    }

    if (spec.sigilVariables && character === "$") {
      const match = /\$(?:\{[^}\n]*\}|[A-Za-z_][\w:]*|[0-9#?@*!$-])/y;
      match.lastIndex = index;
      const found = match.exec(code);
      if (found) {
        const word = found[0];
        out.push(spec.keywords.has(word.toLowerCase()) ? "keyword" : "variable", word);
        index += word.length;
        continue;
      }
    }

    if (spec.annotations && character === "@") {
      IDENTIFIER.lastIndex = index + 1;
      const found = IDENTIFIER.exec(code);
      if (found) {
        out.push("meta", `@${found[0]}`);
        index += found[0].length + 1;
        continue;
      }
    }

    if (/[0-9]/.test(character) && (index === 0 || !/[\w$]/.test(code[index - 1]!))) {
      NUMBER.lastIndex = index;
      const found = NUMBER.exec(code);
      if (found && found[0] !== "") {
        out.push("number", found[0]);
        index += found[0].length;
        continue;
      }
    }

    if (character === "#" && /^#[a-z]+/.test(code.slice(index, index + 12))) {
      // C preprocessor lines: #include, #define…
      const found = /^#[a-z]+/.exec(code.slice(index, index + 16))![0];
      if (spec.keywords.has(found)) {
        out.push("keyword", found);
        index += found.length;
        continue;
      }
    }

    IDENTIFIER.lastIndex = index;
    const identifier = /[A-Za-z_À-￿]/.test(character) ? IDENTIFIER.exec(code) : null;
    if (identifier) {
      const word = identifier[0];
      if (spec.dashedCommands && /^[A-Z][a-z]+$/.test(word) && code[index + word.length] === "-") {
        const dashed = /[A-Z][a-z]+-[A-Z][A-Za-z]+/y;
        dashed.lastIndex = index;
        const command = dashed.exec(code);
        if (command) {
          out.push("function", command[0]);
          index += command[0].length;
          continue;
        }
      }
      let kind: TokenKind = "plain";
      if (keywordOf(word)) kind = "keyword";
      else if (spec.types?.has(word)) kind = "type";
      else if (spec.builtins?.has(word)) kind = "builtin";
      else if (/^\s*\(/.test(code.slice(index + word.length, index + word.length + 8))) kind = "function";
      else if (spec.capitalisedTypes && /^[A-Z][a-z0-9]/.test(word)) kind = "type";
      else if (index > 0 && code[index - 1] === ".") kind = "property";
      out.push(kind, word);
      index += word.length;
      continue;
    }

    OPERATOR.lastIndex = index;
    const operator = OPERATOR.exec(code);
    if (operator) {
      out.push("operator", operator[0]);
      index += operator[0].length;
      continue;
    }

    out.push("plain", character);
    index += 1;
  }
  return out.tokens;
}

/** The end of a string literal opened at `start`; unterminated strings stop at the line. */
function scanString(code: string, start: number, quote: string): number {
  let index = start + 1;
  while (index < code.length) {
    const character = code[index]!;
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === quote) return index + 1;
    if (character === "\n" && quote !== "`") return index;
    index += 1;
  }
  return code.length;
}

/** In data formats, a string or a bare name before `:` or `=` is a key. */
function markKeys(tokens: Token[], language: string): Token[] {
  const result: Token[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    const nextText = next?.text.trimStart() ?? "";
    const separator = language === "toml" ? "=" : ":";
    const isKey =
      (token.kind === "string" || token.kind === "plain" || token.kind === "function") &&
      nextText.startsWith(separator) &&
      token.text.trim() !== "" &&
      !/\n\s*$/.test(token.text);
    if (isKey && token.kind === "plain") {
      // A plain run may hold indentation or a list dash before the key itself.
      const match = /^([\s\S]*?)([\w.\-"' ]+)$/.exec(token.text);
      if (match && match[2]!.trim() !== "") {
        if (match[1]) result.push({ kind: "plain", text: match[1] });
        result.push({ kind: "property", text: match[2]! });
        continue;
      }
    }
    result.push(isKey ? { kind: "property", text: token.text } : token);
  }
  // `[section]` headers in INI and TOML.
  if (language === "toml") {
    return result.flatMap((token) => {
      if (token.kind !== "plain" || !token.text.includes("[")) return [token];
      const parts: Token[] = [];
      let rest = token.text;
      const header = /^(\s*)(\[[^\]\n]+\])/m;
      for (let match = header.exec(rest); match; match = header.exec(rest)) {
        const before = rest.slice(0, match.index + match[1]!.length);
        if (before) parts.push({ kind: "plain", text: before });
        parts.push({ kind: "type", text: match[2]! });
        rest = rest.slice(match.index + match[0].length);
      }
      if (rest) parts.push({ kind: "plain", text: rest });
      return parts;
    });
  }
  return result;
}

function lexMarkup(code: string): Token[] {
  const out = new TokenList();
  let index = 0;
  while (index < code.length) {
    if (code.startsWith("<!--", index)) {
      const end = code.indexOf("-->", index + 4);
      const stop = end < 0 ? code.length : end + 3;
      out.push("comment", code.slice(index, stop));
      index = stop;
      continue;
    }
    if (code[index] === "<" && /[A-Za-z/!?]/.test(code[index + 1] ?? "")) {
      const tag = /<\/?[!?]?[A-Za-z][\w:.-]*/y;
      tag.lastIndex = index;
      const name = tag.exec(code);
      if (name) {
        out.push("tag", name[0]);
        index += name[0].length;
        while (index < code.length && code[index] !== ">" && !code.startsWith("/>", index)) {
          const attr = /[\s]+|[^\s=>/"']+|=|"[^"]*"?|'[^']*'?|\//y;
          attr.lastIndex = index;
          const piece = attr.exec(code);
          if (!piece || piece[0] === "") {
            out.push("plain", code[index]!);
            index += 1;
            continue;
          }
          const text = piece[0];
          const kind: TokenKind = /^\s+$/.test(text)
            ? "plain"
            : text === "="
              ? "operator"
              : text.startsWith('"') || text.startsWith("'")
                ? "string"
                : text === "/"
                  ? "tag"
                  : "attr";
          out.push(kind, text);
          index += text.length;
        }
        const close = code.startsWith("/>", index) ? "/>" : code[index] === ">" ? ">" : "";
        out.push("tag", close);
        index += close.length;
        continue;
      }
    }
    const next = code.indexOf("<", index + 1);
    const stop = next < 0 ? code.length : next;
    out.push("plain", code.slice(index, stop));
    index = stop;
  }
  return out.tokens;
}

function lexCss(code: string): Token[] {
  const out = new TokenList();
  let index = 0;
  let depth = 0;
  while (index < code.length) {
    const character = code[index]!;
    if (code.startsWith("/*", index)) {
      const end = code.indexOf("*/", index + 2);
      const stop = end < 0 ? code.length : end + 2;
      out.push("comment", code.slice(index, stop));
      index = stop;
      continue;
    }
    if (code.startsWith("//", index) && (index === 0 || /\s/.test(code[index - 1]!))) {
      const end = code.indexOf("\n", index);
      const stop = end < 0 ? code.length : end;
      out.push("comment", code.slice(index, stop));
      index = stop;
      continue;
    }
    if (character === '"' || character === "'") {
      const stop = scanString(code, index, character);
      out.push("string", code.slice(index, stop));
      index = stop;
      continue;
    }
    if (character === "{") depth += 1;
    if (character === "}") depth = Math.max(0, depth - 1);
    if (character === "@") {
      const rule = /@[\w-]+/y;
      rule.lastIndex = index;
      const found = rule.exec(code);
      if (found) {
        out.push("keyword", found[0]);
        index += found[0].length;
        continue;
      }
    }
    if (depth > 0) {
      const property = /[\w-]+(?=\s*:)/y;
      property.lastIndex = index;
      const found = property.exec(code);
      if (found && (index === 0 || /[\s;{]/.test(code[index - 1]!))) {
        out.push("property", found[0]);
        index += found[0].length;
        continue;
      }
      const value = /#[0-9a-fA-F]{3,8}\b|-?\d*\.?\d+(?:px|em|rem|%|vh|vw|dvh|s|ms|deg|fr|ch)?\b/y;
      value.lastIndex = index;
      const number = value.exec(code);
      if (number && number[0] !== "" && (index === 0 || !/[\w-]/.test(code[index - 1]!))) {
        out.push("number", number[0]);
        index += number[0].length;
        continue;
      }
      if (code.startsWith("!important", index)) {
        out.push("keyword", "!important");
        index += "!important".length;
        continue;
      }
    } else if (/[.#:]/.test(character) || /[A-Za-z]/.test(character)) {
      const selector = /[.#:]{0,2}[\w-]+/y;
      selector.lastIndex = index;
      const found = selector.exec(code);
      if (found) {
        out.push(found[0].startsWith(".") || found[0].startsWith("#") ? "attr" : found[0].startsWith(":") ? "meta" : "tag", found[0]);
        index += found[0].length;
        continue;
      }
    }
    out.push("plain", character);
    index += 1;
  }
  return out.tokens;
}

function lexDiff(code: string): Token[] {
  const out = new TokenList();
  const lines = code.split("\n");
  lines.forEach((line, index) => {
    const text = index < lines.length - 1 ? `${line}\n` : line;
    const kind: TokenKind = line.startsWith("+++") || line.startsWith("---")
      ? "meta"
      : line.startsWith("+")
        ? "inserted"
        : line.startsWith("-")
          ? "deleted"
          : line.startsWith("@@")
            ? "meta"
            : line.startsWith("diff ") || line.startsWith("index ")
              ? "comment"
              : "plain";
    out.push(kind, text);
  });
  return out.tokens;
}
