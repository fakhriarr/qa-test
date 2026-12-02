import "./only";
import { inflateRawSync } from "node:zlib";
import { Fault } from "./errors";

const MAX_XML = 4 * 1024 * 1024;
const MAX_REQUIREMENT_BYTES = 3 * 1024 * 1024;
const MAX_STATEMENTS = 100;
const MAX_STATEMENT_LENGTH = 300;
const MAX_PDF_PAGES = 40;
const MAX_PDF_TEXT_CHARS = 60_000;
const PDF_TIMEOUT_MS = 10_000;
const bad = () => new Fault(422, "REQUIREMENT_UNREADABLE", "Dokumen requirement tidak dapat dibaca secara lokal.");
const statement = (value: string) => {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length >= 8 ? line.slice(0, MAX_STATEMENT_LENGTH) : null;
};

// Local, bounded DOCX text extraction. Reads only word/document.xml; nothing is executed or sent anywhere.
export function extractDocxStatements(bytes: Buffer): string[] {
  try {
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { end = i; break; }
    }
    if (end < 0) throw bad();
    const count = bytes.readUInt16LE(end + 10);
    let cursor = bytes.readUInt32LE(end + 16);
    if (!count || count > 512) throw bad();
    let xml: Buffer | null = null;
    for (let n = 0; n < count; n++) {
      if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) throw bad();
      const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
      const compressed = bytes.readUInt32LE(cursor + 20), expanded = bytes.readUInt32LE(cursor + 24);
      const nameLen = bytes.readUInt16LE(cursor + 28), extraLen = bytes.readUInt16LE(cursor + 30), commentLen = bytes.readUInt16LE(cursor + 32);
      const local = bytes.readUInt32LE(cursor + 42);
      const name = bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
      cursor += 46 + nameLen + extraLen + commentLen;
      if (/vbaProject|externalLinks|embeddings|\.bin$/i.test(name)) throw new Fault(422, "REQUIREMENT_UNSAFE", "Dokumen mengandung konten aktif/eksternal dan ditolak.");
      if (name !== "word/document.xml") continue;
      if (flags & 1 || ![0, 8].includes(method) || expanded > MAX_XML || bytes.readUInt32LE(local) !== 0x04034b50) throw bad();
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const raw = bytes.subarray(start, start + compressed);
      xml = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_XML + 1 });
      if (xml.length !== expanded) throw bad();
    }
    if (!xml) throw bad();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(xml);
    if (/<!\s*(?:doctype|entity)/i.test(text)) throw new Fault(422, "REQUIREMENT_UNSAFE", "Dokumen mengandung konten aktif/eksternal dan ditolak.");
    const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
      const k = e.toLowerCase();
      if (k === "amp") return "&"; if (k === "lt") return "<"; if (k === "gt") return ">"; if (k === "quot") return '"'; if (k === "apos") return "'";
      const code = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return code > 31 && code < 0x10ffff ? String.fromCodePoint(code) : " ";
    });
    const out: string[] = [];
    for (const para of text.split("</w:p>")) {
      let line = "";
      for (const m of para.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\s*\/>/g)) line += m[1] === undefined ? " " : decode(m[1]);
      line = line.replace(/\s+/g, " ").trim();
      const value = statement(line);
      if (value) out.push(value);
      if (out.length === MAX_STATEMENTS) break;
    }
    return out;
  } catch (error) {
    throw error instanceof Fault ? error : bad();
  }
}

// PDF.js extracts text only. Its legacy build supplies Promise.try on Node 22.
export async function extractPdfStatements(bytes: Buffer): Promise<string[]> {
  if (!bytes.length || bytes.length > MAX_REQUIREMENT_BYTES || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw bad();
  const { getDocument, VerbosityLevel } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: new Uint8Array(bytes),
    verbosity: VerbosityLevel.ERRORS,
    useWorkerFetch: false,
    useSystemFonts: false,
    useWasm: false,
    disableFontFace: true,
    disableAutoFetch: true,
    disableStream: true,
    disableRange: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    enableXfa: false,
    maxImageSize: 0,
    stopAtErrors: true,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void task.destroy().catch(() => {});
      reject(new Fault(422, "REQUIREMENT_UNREADABLE", "Pemrosesan PDF lokal melebihi batas waktu 10 detik."));
    }, PDF_TIMEOUT_MS);
  });
  try {
    const pdf = await Promise.race([task.promise, deadline]);
    if (pdf.numPages < 1 || pdf.numPages > MAX_PDF_PAGES) {
      throw new Fault(422, "REQUIREMENT_UNREADABLE", "PDF melebihi batas pemrosesan lokal 40 halaman.");
    }
    const out: string[] = [];
    let chars = 0;
    pages: for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await Promise.race([pdf.getPage(pageNumber), deadline]);
      const content = await Promise.race([page.getTextContent({ includeMarkedContent: false }), deadline]);
      let line = "";
      const flush = () => {
        const value = statement(line);
        line = "";
        if (value) out.push(value);
      };
      for (const item of content.items) {
        if (!("str" in item)) continue;
        chars += item.str.length;
        if (chars > MAX_PDF_TEXT_CHARS) {
          throw new Fault(422, "REQUIREMENT_UNREADABLE", "PDF melebihi batas pemrosesan lokal 60.000 karakter teks.");
        }
        line += item.str;
        if (item.hasEOL) flush();
        if (out.length === MAX_STATEMENTS) break;
      }
      if (line && out.length < MAX_STATEMENTS) flush();
      if (out.length === MAX_STATEMENTS) break pages;
    }
    if (!out.length) {
      throw new Fault(422, "REQUIREMENT_UNREADABLE", "PDF tidak memiliki teks yang dapat diekstrak; OCR tidak didukung.");
    }
    return out;
  } catch (error) {
    throw error instanceof Fault ? error : bad();
  } finally {
    if (timer) clearTimeout(timer);
    if (!task.destroyed) await task.destroy().catch(() => {});
  }
}
