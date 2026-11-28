# Contributing to LocalHarness

LocalHarness is a personal project I publish in the open. I am not looking for
contributors and I owe no one a review, so please treat a pull request as a
suggestion rather than a transaction: it may be merged, ignored, or closed
because I would rather solve the problem differently. Nothing here is a
commitment.

That said, if you do send something, it has a much better chance when it
preserves the documented trust boundaries and passes the gates below.

## Set up the repository

```powershell
Set-Location <your-localharness-checkout>
npm ci
npm run build
npm test
```

A local `llama-server` is needed for interactive inference, but most unit
tests do not require a model.

## Development checks

Run the checks relevant to your change before opening a pull request:

```bash
npm run lint
npm run build
npm test
npm run test:contract
npm run test:parity
npm run check-audit
```

If you change an application or integration, run the gates listed above and
exercise the affected workflow end to end. Benchmark tasks live outside the
build and are not required.

For the browser and Windows desktop surfaces, the focused checks are:

```bash
npm test -w @localharness/web
npm test -w localharness-desktop
npm run package:desktop
```

## Design expectations

LocalHarness treats model output as untrusted input. Changes must preserve the
Intent → Policy → Execute → Verify pipeline described in
[ARCHITECTURE.md](ARCHITECTURE.md).

Start from the architecture's [contributor map](ARCHITECTURE.md#contributor-map)
instead of searching for the largest file. Make one ownership boundary
responsible for the change and run the gate listed for that boundary.

In particular:

- do not report a mutation as successful without a host-verified
  postcondition;
- keep tool inputs and outputs structured and bounded;
- keep workspace path validation and consent checks in the host;
- distinguish locally verified effects from claims made by external
  services;
- record decisions as transcript events rather than UI-only state;
- add tests for success, failure and cancellation paths.

When splitting a large module, the new module must have a responsibility that
can be named without “helpers”, an explicit input/output contract, and either
a direct test or an existing integration gate that exercises the boundary.
File size alone is not a reason to introduce another layer.

## Pull requests

A useful pull request includes:

- a concise explanation of the problem and the chosen solution;
- tests or a clear reason why the change is documentation-only;
- documentation for user-visible behavior or configuration;
- the commands used to verify the change;
- screenshots for visible UI changes, when applicable.

Keep commits reviewable and do not rewrite unrelated files. By submitting a
contribution, you agree that it will be licensed under the repository's
[MIT License](LICENSE).

## Security issues

Do not open a public issue for a vulnerability. Follow
[SECURITY.md](SECURITY.md) instead.

## Code of Conduct

Be decent to people. The long version is the
[Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md), and concerns go to
me privately through the channel named there — never in a public issue or pull
request.
