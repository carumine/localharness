# Third-party notices

The VS Code, standalone, Web, and desktop artifacts bundle or distribute the
following third-party components. Versions are pinned by `package-lock.json`; the grammar sources and
checksums for the two vendored binaries are recorded in
`packages/syntax-tree/vendor/README.md`.

## Node.js 24.13.0 or 24.19.0 (standalone CLI only)

The standalone CLI contains an unmodified copy of the Node.js executable that
built it, 24.13.0 or 24.19.0. Node.js is distributed under the MIT license and
includes software under additional compatible licenses. The complete
distribution notice of that version is shipped next to the executable as
`NODE-LICENSE` and is retained in source as `legal/NODE-24.13.0-LICENSE` and
`legal/NODE-24.19.0-LICENSE`.

Source: https://github.com/nodejs/node/tree/v24.13.0 and
https://github.com/nodejs/node/tree/v24.19.0

License: https://github.com/nodejs/node/blob/v24.13.0/LICENSE and
https://github.com/nodejs/node/blob/v24.19.0/LICENSE

## web-tree-sitter 0.25.10

Source: https://github.com/tree-sitter/tree-sitter/tree/master/lib/binding_web
License: MIT

Copyright (c) 2018-2024 Max Brunsfeld

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## tree-sitter-wasms 0.1.13

Source: https://github.com/Gregoor/tree-sitter-wasms
License: Unlicense (public domain dedication)

This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or distribute this
software, either in source code form or as a compiled binary, for any purpose,
commercial or non-commercial, and by any means.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

See https://unlicense.org for the complete dedication text.

The package supplies the non-vendored Tree-sitter grammar WASM files in the
artifact. The exact grammar versions used to build `tree-sitter-wasms@0.1.13`
are recorded below from that package's source lockfile. Every listed grammar
is licensed under the MIT terms reproduced in the `web-tree-sitter` section
above; the required copyright notices are retained here.

## Tree-sitter grammar WASM files

- JavaScript — `tree-sitter-javascript` 0.20.4,
  https://github.com/tree-sitter/tree-sitter-javascript — Copyright (c) 2014
  Max Brunsfeld.
- TypeScript and TSX — `tree-sitter-typescript` 0.20.5,
  https://github.com/tree-sitter/tree-sitter-typescript — Copyright (c) 2017
  GitHub.
- Python — `tree-sitter-python` 0.21.0,
  https://github.com/tree-sitter/tree-sitter-python — Copyright (c) 2016 Max
  Brunsfeld.
- Go — `tree-sitter-go` 0.20.0,
  https://github.com/tree-sitter/tree-sitter-go — Copyright (c) 2014 Max
  Brunsfeld.
- Rust — `tree-sitter-rust` 0.20.4,
  https://github.com/tree-sitter/tree-sitter-rust — Copyright (c) 2017 Maxim
  Sokolov.
- Java — `tree-sitter-java` 0.20.2,
  https://github.com/tree-sitter/tree-sitter-java — Copyright (c) 2017 Ayman
  Nadeem.
- C — `tree-sitter-c` 0.20.8,
  https://github.com/tree-sitter/tree-sitter-c — Copyright (c) 2014 Max
  Brunsfeld.
- C++ — `tree-sitter-cpp` 0.20.5,
  https://github.com/tree-sitter/tree-sitter-cpp — Copyright (c) 2014 Max
  Brunsfeld.
- C# — `tree-sitter-c-sharp` 0.20.0,
  https://github.com/tree-sitter/tree-sitter-c-sharp — Copyright (c) 2014 Max
  Brunsfeld.
- Ruby — `tree-sitter-ruby` 0.20.1,
  https://github.com/tree-sitter/tree-sitter-ruby — Copyright (c) 2016 Rob Rix.
- PHP — `tree-sitter-php` 0.22.8,
  https://github.com/tree-sitter/tree-sitter-php — Copyright (c) 2017 Josh
  Vera, GitHub; Copyright (c) 2019 Max Brunsfeld, Amaan Qureshi, Christian
  Frøystad, Caleb White.
- Kotlin — `tree-sitter-kotlin` 0.3.8,
  https://github.com/fwcd/tree-sitter-kotlin — Copyright (c) 2019 fwcd.
- Scala — `tree-sitter-scala` 0.19.0,
  https://github.com/tree-sitter/tree-sitter-scala — Copyright (c) 2018 Max
  Brunsfeld and GitHub.
- Bash — `tree-sitter-bash` 0.20.5,
  https://github.com/tree-sitter/tree-sitter-bash — Copyright (c) 2017 Max
  Brunsfeld.
- Zig — `@tree-sitter-grammars/tree-sitter-zig` 1.1.2,
  https://github.com/tree-sitter-grammars/tree-sitter-zig — Copyright (c) 2024
  Amaan Qureshi <amaanq12@gmail.com>.

## Vendored Tree-sitter grammars

`tree-sitter-swift.wasm` is from tree-sitter-swift release 0.7.3 and
`tree-sitter-lua.wasm` is from tree-sitter-lua release v0.5.0. Both grammar
repositories declare the MIT license reproduced above. Copyright (c) 2021
alex-pinkus applies to tree-sitter-swift, and Copyright (c) 2021 Munif Tanjim
applies to tree-sitter-lua. Their source URLs, release identifiers, SHA-256
checksums and ABI are listed in
`packages/syntax-tree/vendor/README.md`.

## Lucide icons

The application icon (`apps/vscode-extension/media/icon.svg`, and the
`icon.png` rendered from it) is derived from the Lucide icon set. The same
file is the VS Code extension icon and the Windows desktop application icon.

Source: https://github.com/lucide-icons/lucide

License: ISC

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part
of Feather (MIT). All other copyright (c) for Lucide are held by Lucide
Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

## yaml 2.9.1

Source: https://github.com/eemeli/yaml
License: ISC

Copyright Eemeli Aro <eemeli@gmail.com>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.

## undici 7.30.2

The HTTP client of the model providers, bundled into every artifact.

Source: https://github.com/nodejs/undici
License: MIT

MIT License

Copyright (c) Matteo Collina and Undici contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Anthropic TypeScript SDK (`@anthropic-ai/sdk`) 1.12.0

The client of the Anthropic-compatible provider, bundled into every artifact
together with the dependencies listed below. It includes a vendored
`partial-json-parser`, distributed as part of the package under the same
license.

Source: https://github.com/anthropics/anthropic-sdk-typescript
License: Apache License 2.0 (text below, under "Apache License 2.0")

Copyright 2023 Anthropic, PBC.

The package also ships this notice (`LICENSE-MIT`):

This repository changed its license from the MIT License to the Apache License, Version 2.0 (see LICENSE) in version 1.0.0 of the @anthropic-ai/sdk package. The MIT License below still applies to every version published under it, and to third-party contributions merged into this repository before the change.

--------------------------------------------------------------------------------

Copyright 2023 Anthropic, PBC.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Installed with the SDK, not bundled

`npm ci` also installs `json-schema-to-ts` 3.1.1, `ts-algebra` 2.0.0 and
`@babel/runtime` 7.29.14 (all MIT) as dependencies of `@anthropic-ai/sdk`. The
SDK uses `json-schema-to-ts` for types only, so none of the three reaches a
built artifact.

## OpenTelemetry API (`@opentelemetry/api`) 1.10.0

A dependency of `@anthropic-ai/sdk`.

Source: https://github.com/open-telemetry/opentelemetry-js
License: Apache License 2.0 (text below, under "Apache License 2.0")

Copyright The OpenTelemetry Authors

## standardwebhooks 1.1.1

A dependency of `@anthropic-ai/sdk`. The npm package declares the MIT license
and author "Standard Webhooks" in its `package.json` and ships no license file
of its own; the MIT terms are the ones reproduced above for undici, with
"Standard Webhooks" as the copyright holder.

Source: https://github.com/standard-webhooks/standard-webhooks
License: MIT

## @stablelib/base64 1.0.1

A dependency of `standardwebhooks`.

Source: https://github.com/StableLib/stablelib
License: MIT

This software is licensed under the MIT license:

Copyright (C) 2016 Dmitry Chestnykh

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## fast-sha256 1.3.0

A dependency of `standardwebhooks`.

Source: https://github.com/dchest/fast-sha256-js
License: Unlicense

This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <http://unlicense.org>

## Apache License 2.0

The license of `@anthropic-ai/sdk` and `@opentelemetry/api`, as shipped in
their packages:

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```

## Electron 44.11.5 and Chromium

Source: https://github.com/electron/electron
License: MIT (Electron); Chromium and its bundled components retain their own
licenses.

Copyright (c) Electron contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

The Windows desktop installation also carries Electron's
`LICENSE.electron.txt` and Chromium's generated `LICENSES.chromium.html` next
to the application binary.

## Windows installer components

The Windows installer is generated by electron-builder with NSIS 3.0.4.1 and
its bundled installer plug-ins. These components are used by the installer and
are not linked into LocalHarness's application code.

- NSIS 3.0.4.1 — Copyright (c) 1999-2018 Contributors. NSIS source, plug-ins
  and the zlib module use the zlib/libpng license; its bzip2 module uses the
  bzip2 license; its LZMA module uses CPL-1.0 with the authors' explicit linking
  exception. Source and complete terms:
  https://nsis.sourceforge.io/Docs/AppendixI.html.
- Nsis7z 19.00 — Copyright (c) 1999-2016 Igor Pavlov, Nik Medved, Marek
  Mizanin and Stuart Welch. The plug-in follows the 7-Zip source license,
  principally LGPL-2.1-or-later with the license exceptions identified by
  7-Zip. Source and license information:
  https://nsis.sourceforge.io/Nsis7z_plug-in and https://www.7-zip.org/license.txt.
- StdUtils 1.1.4 — Copyright (c) 2004-2018 LoRd_MuldeR
  <mulder2@gmx.de>. Licensed under LGPL-2.1-or-later with the author's NSIS
  plug-in-interface clarification. Source and complete terms:
  https://nsis.sourceforge.io/StdUtils_plug-in.

The installed application places this notice, LocalHarness's license, Electron's
license and Chromium's generated license catalogue next to the application
binary. Corresponding source for the unmodified installer components is
available from the URLs above.

## Trademarks and independent implementations

LocalHarness is an independent personal project. It is not affiliated with,
endorsed by or sponsored by any of the projects, companies or products named in
this file, in the documentation or in the source. Third-party names appear only
to describe interoperability, and each remains the property of its owner.

"OpenAI-compatible" describes the shape of the HTTP chat-completions API a
configured endpoint is expected to speak. It is a statement about a wire
format, not about the operator of that endpoint.
