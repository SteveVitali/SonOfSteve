/**
 * Test-only builders for tiny, deterministic PDF and tar fixtures.
 * Generating them in code keeps binary blobs out of the repo and lets tests
 * craft hostile archives (traversal names, links) that real tools refuse to
 * create.
 */

/**
 * Build a minimal, valid PDF with one Helvetica text line per page.
 * Page text must not contain "(", ")" or "\".
 */
export function buildPdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((text, i) => {
    const contentId = 5 + i * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    const stream = text ? `BT /F1 24 Tf 72 700 Td (${text}) Tj ET` : "";
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });

  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/**
 * supertest `.attach()` options that send a relative path as the multipart
 * filename, like a browser folder upload. form-data honours `filepath` (it
 * would basename a plain `filename`), but supertest's typings omit it.
 */
export function folderUpload(relativePath: string): { filename: string } {
  return { filepath: relativePath } as unknown as { filename: string };
}

export interface TarEntrySpec {
  name: string;
  type?: "file" | "dir" | "symlink" | "hardlink";
  content?: string | Buffer;
  linkname?: string;
}

const TYPE_FLAGS: Record<NonNullable<TarEntrySpec["type"]>, string> = {
  file: "0",
  hardlink: "1",
  symlink: "2",
  dir: "5",
};

function writeField(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value.slice(0, length), offset, length, "latin1");
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

/**
 * Build an uncompressed ustar archive from entry specs. Names are written
 * verbatim (no normalization), so tests can include "..", absolute paths, etc.
 */
export function buildTar(entries: TarEntrySpec[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? "file";
    const data =
      type === "file"
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? "", "utf8")
        : Buffer.alloc(0);

    const header = Buffer.alloc(512, 0);
    writeField(header, 0, 100, entry.name);
    writeField(header, 100, 8, octal(type === "dir" ? 0o755 : 0o644, 8));
    writeField(header, 108, 8, octal(0, 8));
    writeField(header, 116, 8, octal(0, 8));
    writeField(header, 124, 12, octal(data.length, 12));
    writeField(header, 136, 12, octal(1_700_000_000, 12));
    writeField(header, 148, 8, "        ");
    writeField(header, 156, 1, TYPE_FLAGS[type]);
    writeField(header, 157, 100, entry.linkname ?? "");
    writeField(header, 257, 6, "ustar\0");
    writeField(header, 263, 2, "00");
    writeField(header, 265, 32, "user");
    writeField(header, 297, 32, "group");

    let checksum = 0;
    for (const byte of header) checksum += byte;
    writeField(header, 148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const padding = (512 - (data.length % 512)) % 512;
      if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}
