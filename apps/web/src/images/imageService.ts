/**
 * The bridge to the profile's image service: words and pictures in, one PNG out.
 *
 * It sits beside `voice/` for the reason those modules give: together they are
 * the only parts of the web host that dial something other than the model
 * endpoint, and each deserves to be read in one place. The service is an
 * OpenAI-compatible image server — stable-diffusion.cpp's `sd-server` is the one
 * this was measured against — and three properties hold here:
 *
 *   - the page never dials the service itself. The browser posts to this host
 *     and the host posts onward, which is what keeps `connect-src 'self'` in the
 *     page's CSP true and works from a browser that cannot reach the service's
 *     network at all;
 *   - what goes out is checked before it is sent. This host is not a generic
 *     relay for whatever a page chose to base64-encode: only the two formats
 *     the page itself produces are forwarded, and the size of the picture asked
 *     for is decided here, from the picture's own header, not by the page;
 *   - what comes back is bytes from a service, so it is checked before it is
 *     kept. A PNG is stored; an HTML error page with a 200 on it is not.
 *
 * Nothing here involves the chat model. That is the point of the module: a
 * request to draw is answered by the service that draws, and a profile whose
 * chat model cannot see can still edit a photograph.
 */

import { crc32 } from "node:zlib";

/** Pictures one request may carry: the model takes several references. */
export const MAX_REQUEST_IMAGES = 4;

/**
 * Ceiling on the words of one request.
 *
 * A description of a picture is a paragraph, not a document, and the text
 * encoder on the far side has a window of its own. The number exists so this
 * route cannot be handed a book.
 */
export const MAX_IMAGE_PROMPT_CHARS = 4_000;

/**
 * Ceiling on one picture coming back.
 *
 * A megapixel PNG of a photograph is two to three megabytes. Twenty-four is
 * never reached by a picture that was asked for; it is here because the
 * alternative is a service that answers with a gigabyte and a host that
 * buffers it.
 */
export const MAX_RESULT_BYTES = 24 * 1024 * 1024;

/**
 * Pixel budget of the picture asked for: one megapixel.
 *
 * It is the resolution the model was trained around, and on the GPU this was
 * measured on it is also where the time goes: sampling cost follows the pixel
 * count, and an edit carries the reference picture's tokens on top.
 */
export const OUTPUT_PIXEL_BUDGET = 1024 * 1024;
/** The latent grid: both sides of the output are multiples of this. */
const OUTPUT_GRID = 16;
/** Below this a side stops being a picture and becomes a thumbnail. */
const MIN_OUTPUT_SIDE = 256;
/** What a request with no picture to start from is drawn at. */
const DEFAULT_OUTPUT: ImageSize = { width: 1024, height: 1024 };

/** Budget for one health check of the image service. */
const HEALTH_TIMEOUT_MS = 2_500;

export interface ImageService {
  apiBase: string;
  timeoutMs: number;
}

export interface ImageSize {
  width: number;
  height: number;
}

/** One picture to edit, decoded from the data URL the page sent. */
export interface SourceImage {
  bytes: Buffer;
  contentType: "image/png" | "image/jpeg";
  size: ImageSize;
}

/** The PNG signature: the eight bytes every PNG starts with. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * The pixel size of a PNG or JPEG, read from its own header.
 *
 * The page could have been asked for these two numbers, and that is exactly why
 * it is not: the size decides how much work the GPU is about to do, so it is
 * read from the bytes that will actually be sent rather than from a claim
 * beside them. Returns undefined for anything that is not one of the two
 * formats, which is how a mislabelled upload is refused.
 */
export function imageSize(bytes: Buffer): ImageSize | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    // IHDR is always the first chunk: width and height are its first fields.
    if (bytes.toString("ascii", 12, 16) !== "IHDR") return undefined;
    return positiveSize(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // A JPEG is a run of segments; the frame header (SOF0…SOF15) carries the
    // size. Three markers in that range are not frame headers and are skipped
    // like any other segment: DHT (C4), JPG (C8) and DAC (CC).
    let offset = 2;
    while (offset + 9 <= bytes.length) {
      if (bytes[offset] !== 0xff) return undefined;
      const marker = bytes[offset + 1]!;
      // Fill bytes before a marker, and markers that stand alone.
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      const length = bytes.readUInt16BE(offset + 2);
      if (length < 2) return undefined;
      const frameHeader =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (frameHeader) {
        return positiveSize(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
      }
      offset += 2 + length;
    }
  }
  return undefined;
}

function positiveSize(width: number, height: number): ImageSize | undefined {
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * Decode one data URL the page sent into a picture this module will forward.
 *
 * PNG and JPEG only, and decided by the bytes: those are the two formats the
 * page's own canvas produces, so anything else arriving here did not come from
 * the composer. The label in the URL is not consulted for the same reason the
 * size is not taken from the page.
 */
export function sourceImage(dataUrl: string): SourceImage | undefined {
  const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) return undefined;
  const bytes = Buffer.from(match[1]!, "base64");
  const size = imageSize(bytes);
  if (!size) return undefined;
  return {
    bytes,
    contentType: bytes[0] === 0x89 ? "image/png" : "image/jpeg",
    size,
  };
}

/**
 * The size to ask the service for, given the picture being edited.
 *
 * The shape of the source is kept and its area is brought down — never up — to
 * the pixel budget, then each side is rounded to the model's grid. Not asking
 * at all would have worked too: the service falls back to the reference's own
 * size. But then a page that sent 1600×1200 would be asking a laptop GPU for
 * two megapixels, and a side that is not a multiple of sixteen is cropped by
 * the service where nobody chose.
 */
export function outputSize(source: ImageSize | undefined): ImageSize {
  if (!source) return DEFAULT_OUTPUT;
  const scale = Math.min(1, Math.sqrt(OUTPUT_PIXEL_BUDGET / (source.width * source.height)));
  const side = (value: number): number =>
    Math.max(MIN_OUTPUT_SIDE, Math.round((value * scale) / OUTPUT_GRID) * OUTPUT_GRID);
  return { width: side(source.width), height: side(source.height) };
}

/**
 * The words of a request, as they are safe to hand to the service.
 *
 * `sd-server` reads generation parameters out of the prompt itself, from a
 * `<sd_cpp_extra_args>{…}</sd_cpp_extra_args>` block: steps, size, seed and
 * the rest. That is a convenience for someone calling it by hand and a hole
 * for a host that forwards what a page typed — the size this module computes
 * would be whatever the prompt said instead. The tags are removed, so the
 * block arrives as ordinary words and configures nothing.
 */
export function servicePrompt(text: string): string {
  return text.replace(/<\/?sd_cpp_extra_args>/gi, " ").trim();
}

/**
 * Compose a multipart/form-data body carrying several files under one field.
 *
 * By hand rather than with `FormData`, for the reason `voice/transcription.ts`
 * gives: the wire format is the thing being matched against another project's
 * server, and this keeps the exact bytes in view. Text fields come first so the
 * parser on the far side meets the small parts before the megabytes.
 */
export function multipartImages(
  boundary: string,
  fields: Readonly<Record<string, string>>,
  field: string,
  images: readonly SourceImage[],
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }
  images.forEach((image, index) => {
    const extension = image.contentType === "image/png" ? "png" : "jpg";
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="${field}"; ` +
          `filename="image-${index + 1}.${extension}"\r\ncontent-type: ${image.contentType}\r\n\r\n`,
        "utf8",
      ),
      image.bytes,
      Buffer.from("\r\n", "utf8"),
    );
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const body = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

/**
 * Read the picture out of what the service answered.
 *
 * The envelope is OpenAI's: `{ "data": [ { "b64_json": "…" } ] }`. Strict about
 * the result, as `transcriptFrom` is about its own: a body that carries no PNG
 * returns undefined and becomes a failure upstream — never an empty or broken
 * file presented as a picture, which would look like a model that drew nothing.
 */
export function pictureFrom(body: string): { png: Buffer; size: ImageSize } | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const data = (parsed as { data?: unknown } | null)?.data;
  const first = Array.isArray(data) ? (data[0] as { b64_json?: unknown } | undefined) : undefined;
  const encoded = first?.b64_json;
  if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  const png = Buffer.from(encoded, "base64");
  if (png.length > MAX_RESULT_BYTES || !png.subarray(0, 8).equals(PNG_SIGNATURE)) return undefined;
  const size = imageSize(png);
  return size ? { png, size } : undefined;
}

/**
 * IPTC digital source types: the vocabulary C2PA, Google and Meta read to tell
 * a picture made by a model from a photograph. A new picture was made by the
 * model; an edit started from a picture that was not itself model-made and was
 * redrawn by it. An edit started only from pictures the model already made is
 * still a generated picture, not a composite: `isMarkedAiGenerated` is what
 * tells the two cases apart.
 */
export const DIGITAL_SOURCE_TYPE = {
  generated: "http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia",
  edited: "http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia",
} as const;

/**
 * Whether an attached picture already declares itself model-made.
 *
 * "Edit again" on a picture this host drew, or a picture that arrived with
 * someone else's provenance metadata, does not start from a photograph: the
 * pixels the model redraws are already synthetic, so the result is synthetic
 * all the way down and the honest label is `trainedAlgorithmicMedia`, not the
 * composite one.
 *
 * The check is a case-sensitive search for the generated URL in the file's
 * bytes. Both formats carry their XMP uncompressed — PNG in an iTXt or tEXt
 * chunk, JPEG in an APP1 segment — so the URL sits there as plain bytes and no
 * XML parser or new dependency is needed. The composite URL cannot collide
 * with this one: it reads `compositeWithTrainedAlgorithmicMedia`, with a
 * capital T where this one has a lowercase t, so a picture marked as an edit
 * is not mistaken for a generated one. XMP that is compressed (a zTXt chunk)
 * is not seen, which leaves the edit label: the reading that never claims more
 * than it knows.
 */
export function isMarkedAiGenerated(image: SourceImage): boolean {
  return image.bytes.includes(Buffer.from(DIGITAL_SOURCE_TYPE.generated, "ascii"));
}

/** The plain-text label written beside the XMP, for readers that show only text chunks. */
export const AI_GENERATED_LABEL = "AI-generated image";

/** Text chunks this module writes itself, and drops from the service's PNG before writing them. */
const OWN_TEXT_KEYWORDS = new Set(["XML:com.adobe.xmp", "Comment", "Software"]);

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** The keyword of a tEXt, zTXt or iTXt chunk: the Latin-1 bytes before the first NUL. */
function textKeyword(data: Buffer): string {
  const end = data.indexOf(0);
  return data.toString("latin1", 0, end < 0 ? data.length : end);
}

/**
 * Mark a picture as made by a model, in the file itself.
 *
 * The EU AI Act (Article 50(2)) asks that synthetic images be marked in a
 * machine-readable way, and a picture saved from the chat travels without the
 * chat around it. Two chunks go in right after IHDR, where every reader looks:
 *
 *   - an iTXt `XML:com.adobe.xmp` packet with `Iptc4xmpExt:DigitalSourceType`,
 *     the field ExifTool, Adobe tools and the large platforms read;
 *   - tEXt `Comment` and `Software`, for viewers that show only plain text.
 *
 * Text chunks the service wrote under the same keywords are dropped so the file
 * carries one answer, not two; every other chunk (the service's own
 * `parameters`, the pixels) is copied byte for byte, and bytes after IEND are
 * dropped. This is a declaration, not a watermark: anyone can strip metadata,
 * and the README says so.
 *
 * It fails closed: a buffer it cannot walk from a 13-byte IHDR to IEND returns
 * undefined, and the caller refuses the picture rather than storing one
 * without the marking.
 */
export function markAiGenerated(png: Buffer, origin: keyof typeof DIGITAL_SOURCE_TYPE): Buffer | undefined {
  // Signature (8) + IHDR (12 + 13) + IEND (12): the smallest walkable PNG.
  if (
    png.length < 45 ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return undefined;
  }
  const ihdrEnd = 33;
  const kept: Buffer[] = [];
  let offset = ihdrEnd;
  let ended = false;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > png.length) return undefined;
    const type = png.toString("ascii", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    const ownText = (type === "tEXt" || type === "iTXt" || type === "zTXt") && OWN_TEXT_KEYWORDS.has(textKeyword(data));
    if (!ownText) kept.push(png.subarray(offset, end));
    offset = end;
    if (type === "IEND") {
      ended = true;
      break;
    }
  }
  if (!ended) return undefined;
  const xmp =
    `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>` +
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">` +
    `<rdf:Description rdf:about="" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" ` +
    `Iptc4xmpExt:DigitalSourceType="${DIGITAL_SOURCE_TYPE[origin]}" xmp:CreatorTool="LocalHarness">` +
    `<dc:description><rdf:Alt><rdf:li xml:lang="x-default">${AI_GENERATED_LABEL}</rdf:li></rdf:Alt></dc:description>` +
    `</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="r"?>`;
  // iTXt: keyword NUL, compression flag 0, method 0, empty language NUL, empty translated keyword NUL, UTF-8 text.
  const itxt = Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\0\0\0\0", "latin1"), Buffer.from(xmp, "utf8")]);
  return Buffer.concat([
    png.subarray(0, ihdrEnd),
    pngChunk("iTXt", itxt),
    pngChunk("tEXt", Buffer.from(`Comment\0${AI_GENERATED_LABEL}`, "latin1")),
    pngChunk("tEXt", Buffer.from("Software\0LocalHarness", "latin1")),
    ...kept,
  ]);
}

/**
 * Ask the image service whether it is up, without letting it hold a request.
 *
 * `/sdcpp/v1/capabilities` is `sd-server`'s own route, and it is asked instead
 * of `/v1/models` on purpose. On a machine with one GPU the image server and
 * the chat model take turns on the same port, and `/v1/models` is answered by
 * both: a llama-server sitting where the image server should be would be
 * reported as an image service that is up. Only the server that draws answers
 * this one. Anything else — an error, a 404, a timeout — counts as not
 * available, which is what the image control then says before anyone has
 * waited half a minute for a picture. The check is advice, not a gate: a
 * request is still sent, and a picture that comes back overrules it.
 */
export async function imageServiceHealthy(
  apiBase: string,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const response = await fetch(`${apiBase}/sdcpp/v1/capabilities`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Ask for one picture and return it.
 *
 * With pictures to start from this is an edit, and the size asked for follows
 * the first of them; with none it is a new picture at the default size. The
 * declaration written into the result follows the attachments, not the route:
 * composite only when at least one of them is not already marked as
 * model-made (`isMarkedAiGenerated`). The timeout is the profile's and is
 * enforced here rather than left to the socket,
 * and the caller's signal is honoured alongside it: Stop in the page must reach
 * a request that is otherwise half a minute from answering.
 */
export async function requestPicture(
  service: ImageService,
  request: { prompt: string; images: readonly SourceImage[] },
  signal?: AbortSignal,
): Promise<{ png: Buffer; size: ImageSize }> {
  const prompt = servicePrompt(request.prompt);
  const size = outputSize(request.images[0]?.size);
  const timeout = AbortSignal.timeout(service.timeoutMs);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response: Response;
  if (request.images.length > 0) {
    const boundary = `----localharness${Date.now().toString(36)}`;
    response = await fetch(`${service.apiBase}/v1/images/edits`, {
      method: "POST",
      // Only the content type: the length is the runtime's to set, and a second
      // opinion about it is how a body gets truncated.
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      body: multipartImages(
        boundary,
        { prompt, size: `${size.width}x${size.height}`, output_format: "png" },
        "image[]",
        request.images,
      ),
      signal: abort,
    });
  } else {
    response = await fetch(`${service.apiBase}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, size: `${size.width}x${size.height}`, output_format: "png" }),
      signal: abort,
    });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`image service answered ${response.status}`);
  }
  const picture = pictureFrom(await response.text());
  if (!picture) throw new Error("image service returned no picture");
  // The composite label is for an edit that started from something not made by
  // a model. Redrawing only pictures that already carry the generated mark —
  // "Edit again" — is still a picture made end to end by the model.
  const fromPhotograph = request.images.some((image) => !isMarkedAiGenerated(image));
  const marked = markAiGenerated(picture.png, fromPhotograph ? "edited" : "generated");
  if (!marked) throw new Error("image service returned a picture that could not be marked");
  return { png: marked, size: picture.size };
}
