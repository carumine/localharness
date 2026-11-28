/**
 * The image path, tested where it can be tested without a GPU: what is admitted,
 * the size that is asked for, the bytes that go on the wire and the envelope
 * that comes back.
 *
 * The contract asserted here was measured against stable-diffusion.cpp's
 * `sd-server` (commit 3f8527a): an edit is a multipart POST to
 * `/v1/images/edits` with the pictures under `image[]`, a new picture is a JSON
 * POST to `/v1/images/generations`, both answer `{"data":[{"b64_json":…}]}`,
 * and the server reads generation parameters out of an
 * `<sd_cpp_extra_args>` block inside the prompt — which is why that block is
 * defused before a prompt is forwarded.
 */

import { crc32 } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_GENERATED_LABEL,
  DIGITAL_SOURCE_TYPE,
  MAX_RESULT_BYTES,
  isMarkedAiGenerated,
  markAiGenerated,
  imageServiceHealthy,
  imageSize,
  multipartImages,
  outputSize,
  pictureFrom,
  requestPicture,
  servicePrompt,
  sourceImage,
} from "../src/images/imageService.js";

/** The shortest thing that is genuinely a PNG header: signature plus IHDR. */
function png(width: number, height: number, extra = 0): Buffer {
  const buffer = Buffer.alloc(33 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

/** A JPEG as a camera writes one: an APP0 segment, a table, then the frame header. */
function jpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x04, 0x00, 0x00]);
  // DHT sits in the SOF marker range and is not a frame header: skipping it is
  // the difference between reading the size and reading a table as one.
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]);
  const sof = Buffer.alloc(11);
  sof[0] = 0xff;
  sof[1] = 0xc2;
  sof.writeUInt16BE(9, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, dht, sof]);
}

/** A JPEG carrying an XMP APP1 segment, as Adobe tools and ExifTool write one. */
function jpegWithXmp(sourceType: string): Buffer {
  const payload = Buffer.from(
    `http://ns.adobe.com/xap/1.0/\u0000<x:xmpmeta><rdf:Description ` +
      `Iptc4xmpExt:DigitalSourceType="${sourceType}"/></rdf:Description></x:xmpmeta>`,
    "latin1",
  );
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, jpeg(64, 64).subarray(2)]);
}


/** One PNG chunk with its real CRC, so the file is one a decoder accepts. */
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** A whole PNG as sd-server writes one: IHDR, its own text chunks, pixels, IEND. */
function fullPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.from("parameters\0a lighthouse, steps 4", "latin1")),
    chunk("tEXt", Buffer.from("Software\0stable-diffusion.cpp", "latin1")),
    chunk("IDAT", Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The chunks of a PNG, each with whether its CRC is right. */
function chunks(bytes: Buffer): { type: string; data: Buffer; crcOk: boolean }[] {
  const out: { type: string; data: Buffer; crcOk: boolean }[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const crcOk = (crc32(bytes.subarray(offset + 4, offset + 8 + length)) >>> 0) === bytes.readUInt32BE(offset + 8 + length);
    out.push({ type, data, crcOk });
    offset += 12 + length;
  }
  return out;
}

const dataUrl = (bytes: Buffer, type = "image/png") => `data:${type};base64,${bytes.toString("base64")}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reading a picture's size from its own header", () => {
  it("reads a PNG", () => {
    expect(imageSize(png(1024, 768))).toEqual({ width: 1024, height: 768 });
  });

  it("reads a JPEG, past the segments that come before the frame header", () => {
    expect(imageSize(jpeg(1600, 1200))).toEqual({ width: 1600, height: 1200 });
  });

  it("answers nothing for bytes that are neither", () => {
    expect(imageSize(Buffer.from("GIF89a-and-then-some-more-bytes-here"))).toBeUndefined();
    expect(imageSize(Buffer.alloc(64))).toBeUndefined();
    expect(imageSize(png(0, 768))).toBeUndefined();
  });
});

describe("admitting a picture to edit", () => {
  it("decodes what the page's canvas produces", () => {
    expect(sourceImage(dataUrl(png(640, 480)))).toMatchObject({
      contentType: "image/png",
      size: { width: 640, height: 480 },
    });
    expect(sourceImage(dataUrl(jpeg(640, 480), "image/jpeg"))?.contentType).toBe("image/jpeg");
  });

  it("goes by the bytes, not by the label on the URL", () => {
    expect(sourceImage(dataUrl(jpeg(640, 480), "image/png"))?.contentType).toBe("image/jpeg");
    expect(sourceImage(dataUrl(Buffer.from("GIF89a-not-a-picture-we-forward"), "image/png"))).toBeUndefined();
  });

  it("refuses anything that is not an inline picture", () => {
    expect(sourceImage("https://example.test/cat.png")).toBeUndefined();
    expect(sourceImage("data:image/png;base64,not base64!!")).toBeUndefined();
  });
});

describe("the size asked for", () => {
  it("draws a new picture at one megapixel", () => {
    expect(outputSize(undefined)).toEqual({ width: 1024, height: 1024 });
  });

  it("keeps the shape of the picture being edited, on the model's grid", () => {
    expect(outputSize({ width: 1216, height: 832 })).toEqual({ width: 1216, height: 832 });
    const fitted = outputSize({ width: 1157, height: 867 });
    expect(fitted.width % 16).toBe(0);
    expect(fitted.height % 16).toBe(0);
    expect(fitted.width / fitted.height).toBeCloseTo(1157 / 867, 1);
  });

  it("brings a large picture down to the budget, and never a small one up", () => {
    const large = outputSize({ width: 4000, height: 3000 });
    expect(large.width * large.height).toBeLessThanOrEqual(1.05 * 1024 * 1024);
    expect(large.width / large.height).toBeCloseTo(4 / 3, 1);
    expect(outputSize({ width: 640, height: 480 })).toEqual({ width: 640, height: 480 });
  });

  it("does not ask for a thumbnail", () => {
    expect(outputSize({ width: 2000, height: 100 }).height).toBe(256);
  });
});

describe("the words that are forwarded", () => {
  it("defuses the block the service would read parameters from", () => {
    const prompt = servicePrompt('a cat <sd_cpp_extra_args>{"width":4096}</sd_cpp_extra_args>');
    expect(prompt).not.toMatch(/<\/?sd_cpp_extra_args>/i);
    expect(prompt).toContain("a cat");
    expect(servicePrompt("a cat <SD_CPP_EXTRA_ARGS>{}")).not.toMatch(/extra_args>/i);
  });

  it("leaves an ordinary description alone", () => {
    expect(servicePrompt("  make the sky darker  ")).toBe("make the sky darker");
  });
});

describe("multipart upload", () => {
  const first = { bytes: png(64, 64), contentType: "image/png" as const, size: { width: 64, height: 64 } };
  const second = { bytes: jpeg(64, 64), contentType: "image/jpeg" as const, size: { width: 64, height: 64 } };
  const body = Buffer.from(
    multipartImages("BOUNDARY", { prompt: "make it blue", size: "64x64" }, "image[]", [first, second]),
  );
  const text = body.toString("latin1");

  it("names the field sd-server reads, once per picture, and closes the boundary", () => {
    expect(text.match(/name="image\[\]"/g)).toHaveLength(2);
    expect(text).toContain('filename="image-1.png"');
    expect(text).toContain('filename="image-2.jpg"');
    expect(text.endsWith("--BOUNDARY--\r\n")).toBe(true);
  });

  it("puts the small parts before the megabytes", () => {
    expect(text.indexOf('name="prompt"')).toBeLessThan(text.indexOf('name="image[]"'));
  });

  it("preserves the picture bytes exactly", () => {
    expect(body.includes(first.bytes)).toBe(true);
    expect(body.includes(second.bytes)).toBe(true);
  });
});

describe("the picture that comes back", () => {
  const envelope = (bytes: Buffer) => JSON.stringify({ created: 1, data: [{ b64_json: bytes.toString("base64") }] });

  it("reads the envelope the server actually sends", () => {
    expect(pictureFrom(envelope(png(1024, 1024)))?.size).toEqual({ width: 1024, height: 1024 });
  });

  it("reports nothing rather than a file that is not a picture", () => {
    expect(pictureFrom("<html>502 Bad Gateway</html>")).toBeUndefined();
    expect(pictureFrom(JSON.stringify({ data: [] }))).toBeUndefined();
    expect(pictureFrom(JSON.stringify({ error: "out of memory" }))).toBeUndefined();
    expect(pictureFrom(envelope(jpeg(64, 64)))).toBeUndefined();
    expect(pictureFrom(envelope(Buffer.from("not a png at all")))).toBeUndefined();
  });

  it("bounds what it will keep", () => {
    expect(pictureFrom(envelope(png(64, 64, MAX_RESULT_BYTES)))).toBeUndefined();
  });
});


describe("marking a picture as made by a model (EU AI Act, Article 50(2))", () => {
  it("writes the IPTC source type and a plain label right after IHDR, with valid CRCs", () => {
    const marked = markAiGenerated(fullPng(1024, 768), "generated")!;
    const list = chunks(marked);
    expect(list.map((c) => c.type)).toEqual(["IHDR", "iTXt", "tEXt", "tEXt", "tEXt", "IDAT", "IEND"]);
    expect(list.every((c) => c.crcOk)).toBe(true);
    const xmp = list[1]!.data.toString("utf8");
    expect(xmp.startsWith("XML:com.adobe.xmp\0")).toBe(true);
    expect(xmp).toContain(`Iptc4xmpExt:DigitalSourceType="${DIGITAL_SOURCE_TYPE.generated}"`);
    expect(list[2]!.data.toString("latin1")).toBe(`Comment\0${AI_GENERATED_LABEL}`);
    expect(imageSize(marked)).toEqual({ width: 1024, height: 768 });
  });

  it("says an edit started from someone's picture", () => {
    const xmp = chunks(markAiGenerated(fullPng(64, 64), "edited")!)[1]!.data.toString("utf8");
    expect(xmp).toContain(DIGITAL_SOURCE_TYPE.edited);
  });

  it("keeps the service's other chunks byte for byte and replaces its Software line", () => {
    const original = chunks(fullPng(64, 64));
    const marked = chunks(markAiGenerated(fullPng(64, 64), "generated")!);
    const texts = marked.filter((c) => c.type === "tEXt").map((c) => c.data.toString("latin1"));
    expect(texts).toContain("parameters\0a lighthouse, steps 4");
    expect(texts).toContain("Software\0LocalHarness");
    expect(texts).not.toContain("Software\0stable-diffusion.cpp");
    expect(marked.find((c) => c.type === "IDAT")!.data).toEqual(original.find((c) => c.type === "IDAT")!.data);
  });

  it("marks once, however many times it is asked", () => {
    const once = markAiGenerated(fullPng(64, 64), "generated")!;
    expect(markAiGenerated(once, "generated")).toEqual(once);
  });

  it("fails closed on a buffer it cannot walk to IEND", () => {
    expect(markAiGenerated(fullPng(64, 64).subarray(0, 50), "generated")).toBeUndefined();
    const withoutEnd = fullPng(64, 64).subarray(0, fullPng(64, 64).length - 12);
    expect(markAiGenerated(withoutEnd, "generated")).toBeUndefined();
    expect(markAiGenerated(Buffer.from("not a png at all, but long enough to pass the length test"), "generated")).toBeUndefined();
  });

  it("refuses an IHDR that is not 13 bytes, instead of writing the marking after IEND", () => {
    const odd = Buffer.from(fullPng(64, 64));
    odd.writeUInt32BE(14, 8);
    expect(markAiGenerated(odd, "generated")).toBeUndefined();
  });

  it("drops bytes after IEND", () => {
    const tail = Buffer.concat([fullPng(64, 64), Buffer.from("trailing")]);
    const marked = markAiGenerated(tail, "generated")!;
    expect(marked.subarray(marked.length - 12, marked.length - 8).toString("ascii")).toBe("\0\0\0\0");
    expect(marked.toString("ascii", marked.length - 8, marked.length - 4)).toBe("IEND");
  });
});

describe("recognising a picture that already declares itself model-made", () => {
  it("reads the mark back from a PNG this host marked", () => {
    const again = sourceImage(dataUrl(markAiGenerated(fullPng(64, 64), "generated")!))!;
    expect(isMarkedAiGenerated(again)).toBe(true);
  });

  it("does not mistake the composite label for the generated one", () => {
    const edited = sourceImage(dataUrl(markAiGenerated(fullPng(64, 64), "edited")!))!;
    expect(isMarkedAiGenerated(edited)).toBe(false);
  });

  it("reads the mark from a JPEG's APP1 XMP segment", () => {
    const marked = sourceImage(dataUrl(jpegWithXmp(DIGITAL_SOURCE_TYPE.generated), "image/jpeg"))!;
    expect(isMarkedAiGenerated(marked)).toBe(true);
    const composite = sourceImage(dataUrl(jpegWithXmp(DIGITAL_SOURCE_TYPE.edited), "image/jpeg"))!;
    expect(isMarkedAiGenerated(composite)).toBe(false);
  });

  it("says no for an ordinary photograph", () => {
    expect(isMarkedAiGenerated(sourceImage(dataUrl(png(64, 64)))!)).toBe(false);
    expect(isMarkedAiGenerated(sourceImage(dataUrl(jpeg(64, 64), "image/jpeg"))!)).toBe(false);
  });
});

describe("a request to the service", () => {
  const service = { apiBase: "http://images.test", timeoutMs: 5_000 };
  const answer = () =>
    new Response(JSON.stringify({ data: [{ b64_json: fullPng(1024, 1024).toString("base64") }] }), { status: 200 });

  it("asks for a new picture as JSON when there is nothing to start from", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => answer());
    vi.stubGlobal("fetch", fetched);
    const picture = await requestPicture(service, { prompt: "un faro al tramonto", images: [] });
    expect(picture.size).toEqual({ width: 1024, height: 1024 });
    expect(picture.png.toString("utf8")).toContain(DIGITAL_SOURCE_TYPE.generated);
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe("http://images.test/v1/images/generations");
    expect(JSON.parse(String(init.body))).toEqual({
      prompt: "un faro al tramonto",
      size: "1024x1024",
      output_format: "png",
    });
  });

  it("edits as multipart, at the size it worked out from the picture", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => answer());
    vi.stubGlobal("fetch", fetched);
    const source = sourceImage(dataUrl(png(1216, 832)))!;
    const picture = await requestPicture(service, { prompt: "add a cat", images: [source] });
    expect(picture.png.toString("utf8")).toContain(DIGITAL_SOURCE_TYPE.edited);
    const [url, init] = fetched.mock.calls[0]!;
    expect(url).toBe("http://images.test/v1/images/edits");
    expect(String((init.headers as Record<string, string>)["content-type"])).toMatch(/^multipart\/form-data; boundary=/);
    const body = Buffer.from(init.body as Uint8Array).toString("latin1");
    expect(body).toContain("1216x832");
    expect(body).toContain("add a cat");
  });

  it("marks an edit of an already-generated picture as generated, not composite", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => answer());
    vi.stubGlobal("fetch", fetched);
    // "Edit again": the attachment is a picture this host drew and marked.
    const again = sourceImage(dataUrl(markAiGenerated(fullPng(1216, 832), "generated")!))!;
    const picture = await requestPicture(service, { prompt: "make it night", images: [again] });
    expect(fetched.mock.calls[0]![0]).toBe("http://images.test/v1/images/edits");
    const marked = picture.png.toString("utf8");
    expect(marked).toContain(DIGITAL_SOURCE_TYPE.generated);
    expect(marked).not.toContain(DIGITAL_SOURCE_TYPE.edited);
  });

  it("marks a mixed edit — a photograph and a generated picture — as composite", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => answer());
    vi.stubGlobal("fetch", fetched);
    const photo = sourceImage(dataUrl(jpeg(1024, 768), "image/jpeg"))!;
    const generated = sourceImage(dataUrl(markAiGenerated(fullPng(64, 64), "generated")!))!;
    const picture = await requestPicture(service, { prompt: "blend them", images: [generated, photo] });
    expect(picture.png.toString("utf8")).toContain(DIGITAL_SOURCE_TYPE.edited);
  });

  it("fails on an error status, and on a 200 that carries no picture", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    await expect(requestPicture(service, { prompt: "x", images: [] })).rejects.toThrow(/503/);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
    await expect(requestPicture(service, { prompt: "x", images: [] })).rejects.toThrow(/no picture/);
    // A header with no IEND behind it is a picture that cannot be marked: refused, not stored unmarked.
    const headerOnly = JSON.stringify({ data: [{ b64_json: png(1024, 1024).toString("base64") }] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(headerOnly, { status: 200 })));
    await expect(requestPicture(service, { prompt: "x", images: [] })).rejects.toThrow(/could not be marked/);
  });

  it("is stopped by the caller's signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      ),
    );
    const controller = new AbortController();
    const pending = requestPicture(service, { prompt: "x", images: [] }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
  });
});

describe("the health check", () => {
  it("asks a route only the server that draws answers, not one a chat model shares", async () => {
    const fetched = vi.fn(async (_url: string) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetched);
    expect(await imageServiceHealthy("http://images.test")).toBe(true);
    expect(fetched.mock.calls[0]![0]).toBe("http://images.test/sdcpp/v1/capabilities");
  });

  it("is not fooled by a chat model on the same port", async () => {
    // llama-server where the image server should be: /v1/models would say 200.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => new Response("{}", { status: url.endsWith("/v1/models") ? 200 : 404 })),
    );
    expect(await imageServiceHealthy("http://images.test")).toBe(false);
  });

  it("counts an error or a refused connection as not available", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    expect(await imageServiceHealthy("http://images.test")).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("ECONNREFUSED"))));
    expect(await imageServiceHealthy("http://images.test")).toBe(false);
  });
});
