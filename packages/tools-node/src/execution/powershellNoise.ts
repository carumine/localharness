/**
 * What Windows PowerShell 5.1 wraps around the first line a native program
 * writes to stderr once the command redirects it (`2>&1`, which models add by
 * habit):
 *
 *     py : ............................
 *     In riga:1 car:44
 *     + ... .version)"; py -3 -m unittest discover -s docker/control-api ...
 *     +                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
 *         + CategoryInfo          : NotSpecified: (.........:String) [], RemoteException
 *         + FullyQualifiedErrorId : NativeCommandError
 *
 * That is a test run that passed. The frame says "error", "exception" and
 * echoes the command; the one line of output in it is the first. It was on
 * 154 command results in one set of recorded transcripts, about one in
 * twelve, and a model reading "NativeCommandError" over a green run has every
 * reason to go and fix something.
 *
 * Only the frame is removed, and only when every part of it is found in its
 * place: the line the program wrote is kept as the program wrote it. A frame
 * the console wrapped or the output cap cut in two is left alone.
 */

const NATIVE_ERROR_ID = /^\s+\+ FullyQualifiedErrorId : NativeCommandError\s*$/;
const CATEGORY = /^\s+\+ CategoryInfo\s+: /;
const UNDERLINE = /^\+\s+~+\s*$/;
const SOURCE = /^\+ /;
/** "At line:1 char:75", "In riga:1 car:75", "In C:\…\pnpm.ps1:14 car:3". */
const POSITION = /^\S.*:\d+ \p{L}+:\d+\s*$/u;
/** "name : first line of stderr"; the name is a command, so it has no blank. */
const HEAD = /^([^\s:]+) : (.*)$/;
/** A first stderr record longer than the console is continued on more lines. */
const MAX_CONTINUATION_LINES = 4;

export function withoutNativeErrorFrames(text: string): string {
  if (!text.includes("NativeCommandError")) return text;
  const lines = text.split("\n");
  // PowerShell ends its lines with CRLF. The shapes are tested without the
  // CR, and every line that is kept keeps the ending it had.
  const bare = (index: number): string => {
    const line = lines[index]!;
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  };
  const dropped = new Set<number>();
  for (let end = 0; end < lines.length; end += 1) {
    if (!NATIVE_ERROR_ID.test(bare(end))) continue;
    const category = end - 1;
    const position = category - 3;
    if (
      position < 1 ||
      !CATEGORY.test(bare(category)) ||
      !UNDERLINE.test(bare(category - 1)) ||
      !SOURCE.test(bare(category - 2)) ||
      !POSITION.test(bare(position))
    ) {
      continue;
    }
    let head = -1;
    for (let index = position - 1; index >= Math.max(0, position - 1 - MAX_CONTINUATION_LINES); index -= 1) {
      if (dropped.has(index)) break;
      if (HEAD.test(bare(index))) {
        head = index;
        break;
      }
    }
    if (head < 0) continue;
    lines[head] = bare(head).replace(HEAD, "$2") + (lines[head]!.endsWith("\r") ? "\r" : "");
    for (let index = position; index <= end; index += 1) dropped.add(index);
    // The frame ends with one blank line of its own.
    if (lines[end + 1] !== undefined && lines[end + 1]!.trim() === "") dropped.add(end + 1);
  }
  return dropped.size === 0
    ? text
    : lines.filter((_line, index) => !dropped.has(index)).join("\n");
}
