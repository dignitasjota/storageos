import { BadRequestException } from '@nestjs/common';
import JSZip from 'jszip';

/** Tope de un Excel de importación una vez descomprimido. */
export const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_XLSX_ENTRIES = 2000;

/**
 * Bytes reales una vez descomprimido, sin fiarse del tamaño que declara el
 * propio zip (un fichero preparado puede declarar menos): se descomprime a
 * trozos, contando y tirando cada trozo, y se para al pasar del tope.
 */
export async function uncompressedTooLarge(
  entries: JSZip.JSZipObject[],
  maxBytes: number,
): Promise<boolean> {
  let total = 0;
  for (const entry of entries) {
    const over = await new Promise<boolean>((resolve, reject) => {
      const stream = entry.nodeStream('nodebuffer');
      let done = false;
      stream.on('data', (chunk: Buffer) => {
        if (done) return;
        total += chunk.length;
        if (total > maxBytes) {
          done = true;
          stream.pause();
          resolve(true);
        }
      });
      stream.on('error', (err: Error) => {
        if (!done) reject(err);
      });
      stream.on('end', () => {
        if (!done) resolve(false);
      });
    });
    if (over) return true;
  }
  return false;
}

/**
 * Corta un Excel «bomba» antes de abrirlo en memoria. Un fichero que no es un
 * zip se deja pasar: ya fallará al leerlo.
 */
export async function assertXlsxSize(buffer: Buffer, maxBytes: number): Promise<void> {
  const zip = await JSZip.loadAsync(buffer).catch(() => null);
  if (!zip) return;
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.length > MAX_XLSX_ENTRIES || (await uncompressedTooLarge(entries, maxBytes))) {
    throw new BadRequestException({
      code: 'file_too_large',
      message: 'El Excel ocupa demasiado una vez descomprimido. Divídelo en varios ficheros.',
    });
  }
}
