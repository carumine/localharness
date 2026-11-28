/**
 * The frame Windows PowerShell 5.1 puts around a native program's first
 * stderr line, and the rule for removing it: the frame goes, the line the
 * program wrote stays, and anything that is not exactly that frame is left.
 */

import { describe, expect, it } from "vitest";
import { withoutNativeErrorFrames } from "../src/execution/powershellNoise.js";

const FRAME = [
  "In riga:1 car:44",
  '+ ... .version)"; py -3 -m unittest discover -s docker/control-api -p "test ...',
  "+                 ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
  "    + CategoryInfo          : NotSpecified: (............................:String) [], RemoteException",
  "    + FullyQualifiedErrorId : NativeCommandError",
  " ",
];

describe("withoutNativeErrorFrames", () => {
  // Recorded: a unittest run that passed, its dots written to stderr.
  it("keeps the line the program wrote and drops the frame around it", () => {
    const text = [
      "3.13.1",
      "py : ............................",
      ...FRAME,
      "----------------------------------------------------------------------",
      "Ran 28 tests in 0.412s",
      "",
      "OK",
    ].join("\n");

    expect(withoutNativeErrorFrames(text)).toBe(
      [
        "3.13.1",
        "............................",
        "----------------------------------------------------------------------",
        "Ran 28 tests in 0.412s",
        "",
        "OK",
      ].join("\n"),
    );
  });

  // What PowerShell really emits. The first version of this filter was tested
  // on "\n" alone and removed nothing from any of the 154 recorded outputs.
  it("works on the CRLF line endings PowerShell writes, and keeps them", () => {
    const text = ["py : ....", ...FRAME, "Ran 4 tests in 0.1s", "OK", ""].join("\r\n");

    expect(withoutNativeErrorFrames(text)).toBe(
      ["....", "Ran 4 tests in 0.1s", "OK", ""].join("\r\n"),
    );
  });

  it("keeps a first line long enough to continue on the next", () => {
    const text = [
      "python3.exe : Python was not found; run without arguments to install from the Microsoft Store, or disable this ",
      "shortcut from Settings > Apps > Advanced app settings > App execution aliases.",
      "At line:1 char:235",
      '+ ... ction SilentlyContinue) { & $p -c "print(1)" 2>&1 | Selec ...',
      "+                               ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
      "    + CategoryInfo          : NotSpecified: (Python was not ...cution aliases.:String) [], RemoteException",
      "    + FullyQualifiedErrorId : NativeCommandError",
      " ",
      "exit code 1",
    ].join("\n");

    expect(withoutNativeErrorFrames(text)).toBe(
      [
        "Python was not found; run without arguments to install from the Microsoft Store, or disable this ",
        "shortcut from Settings > Apps > Advanced app settings > App execution aliases.",
        "exit code 1",
      ].join("\n"),
    );
  });

  it("handles a position inside a script and several frames in one output", () => {
    const text = [
      "pnpm.exe : Progress: resolved 0",
      "In C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.ps1:14 car:3",
      '+   & "$basedir/node_modules/pnpm/pnpm.exe" $args',
      "+   ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
      "    + CategoryInfo          : NotSpecified: (Progress: resolved 0:String) [], RemoteException",
      "    + FullyQualifiedErrorId : NativeCommandError",
      " ",
      "done",
      "git : warning: LF will be replaced by CRLF",
      ...FRAME,
    ].join("\n");

    expect(withoutNativeErrorFrames(text)).toBe(
      ["Progress: resolved 0", "done", "warning: LF will be replaced by CRLF"].join("\n"),
    );
  });

  it.each([
    ["no frame at all", "error TS2304: Cannot find name 'x'\nexit code 2"],
    [
      "an error that is not a native command's",
      [
        "Get-Item : Cannot find path 'C:\\x' because it does not exist.",
        "At line:1 char:1",
        "+ Get-Item C:\\x",
        "+ ~~~~~~~~~~~~~",
        "    + CategoryInfo          : ObjectNotFound: (C:\\x:String) [Get-Item], ItemNotFoundException",
        "    + FullyQualifiedErrorId : PathNotFound,Microsoft.PowerShell.Commands.GetItemCommand",
      ].join("\n"),
    ],
    [
      "a frame the output cap cut in two",
      ["    + CategoryInfo          : NotSpecified: (x:String) [], RemoteException", "    + FullyQualifiedErrorId : NativeCommandError"].join("\n"),
    ],
    [
      "a frame with no line of output before it",
      ["some text without the shape", ...FRAME].join("\n"),
    ],
  ])("leaves %s as it is", (_name, text) => {
    expect(withoutNativeErrorFrames(text)).toBe(text);
  });
});
