# The three language servers LocalHarness ships presets for, installed together
# so the smoke has something real to talk to. The image exists because the
# prerequisite is the hard part: a test that skips when a server is missing is
# a green tick that proves nothing, and asking every contributor to install
# three build environments is asking for a suite that fails by accident.
FROM node:24-bookworm

# Go comes from the official image, not from apt: Debian's golang-go is old
# enough that `go install gopls@latest` refuses the module's go directive,
# which is a packaging accident, not a fact about the language server.
COPY --from=golang:1.25-bookworm /usr/local/go /usr/local/go
ENV GOPATH=/opt/go
ENV PATH=/opt/go/bin:/usr/local/go/bin:$PATH

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv python3-pip \
    && rm -rf /var/lib/apt/lists/*

# gopls, the Go language server.
RUN go install golang.org/x/tools/gopls@latest

# pylsp, in a virtualenv because Debian's Python is externally managed.
# `[all]`, the same extra the preset names: the bare package ships no linter,
# so it starts, answers symbol queries, and reports zero diagnostics forever —
# a server that looks healthy and sees nothing.
RUN python3 -m venv /opt/pylsp && /opt/pylsp/bin/pip install --no-cache-dir 'python-lsp-server[all]'
ENV PATH=/opt/pylsp/bin:$PATH

# typescript-language-server, from the same registry a user would.
# typescript@5, not @latest: TypeScript 7 is the native port and no longer
# ships lib/tsserver.js, which is the exact file the language server drives.
RUN npm install -g typescript-language-server typescript@5

# The smoke arrives as one bundled file (see scripts/lsp-smoke.mjs): no
# node_modules, no host mount, nothing to drift between the two sides.
WORKDIR /smoke
COPY smoke.mjs ./smoke.mjs
COPY workspace ./workspace

# typescript-language-server looks for the compiler *in the project*, not on
# the global path: without this the handshake fails with "Could not find a
# valid TypeScript installation" and the smoke would be measuring the fixture
# rather than the wiring.
RUN cd workspace && npm install --no-save --no-audit --no-fund typescript@5

# Warm the Go module cache so the first gopls handshake is not also a download.
RUN cd workspace && go mod tidy || true

ENTRYPOINT ["node", "/smoke/smoke.mjs"]
