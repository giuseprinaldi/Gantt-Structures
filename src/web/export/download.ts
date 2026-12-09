/**
 * Hands a generated file to the browser to save.
 */

export const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv;charset=utf-8',
  xml: 'application/xml',
} as const;

/** A file name that is safe on Windows, macOS and Linux, without an extension. */
export function safeFilename(title: string, fallback = 'structure'): string {
  const cleaned = title
    .normalize('NFKC')
    // Characters Windows forbids in file names, and control characters.
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows drops trailing dots and spaces, which makes such names impossible to open.
    .replace(/[. ]+$/, '')
    .slice(0, 80)
    .trim();
  if (!cleaned) return fallback;
  // Device names Windows reserves whatever the extension.
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) ? `${cleaned}_` : cleaned;
}

export function downloadBytes(filename: string, content: Uint8Array | string, mime: string): void {
  const blob = new Blob([content as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoking straight away can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
