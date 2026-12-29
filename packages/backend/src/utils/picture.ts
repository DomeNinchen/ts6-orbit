import type { Response } from 'express';
import { PREVIEW_MAX_BYTES } from '@ts6/common';
import { AppError } from '../middleware/error-handler.js';
import { ftDownloadBytes } from '../ts-client/file-transfer.js';
import { initDownload, type RepositoryScope } from './file-repository.js';
import { MAX_PREVIEW_PIXELS, sniffImage } from './image-sniff.js';

export const pictureTooLarge = (bytes: number) =>
  new AppError(413, 'The file is too large to preview', `${bytes} bytes, the limit is ${PREVIEW_MAX_BYTES} bytes`);

/**
 * Reads a file somebody put on the TeamSpeak server and hands it out as a picture: only what its
 * own bytes show to be one of the five browser formats, and only up to a size a browser can take.
 */
export async function sendPicture(res: Response, scope: RepositoryScope, path: string, cacheControl: string): Promise<void> {
  const { ticket, host } = await initDownload(scope, path);
  if (ticket.size === 0 || ticket.size > PREVIEW_MAX_BYTES) throw pictureTooLarge(ticket.size);
  const data = await ftDownloadBytes(host, ticket.port, ticket.ftkey, ticket.size);

  const image = sniffImage(data);
  if (!image) throw new AppError(415, 'This file is not an image the preview can show');
  if (image.width * image.height > MAX_PREVIEW_PIXELS) {
    throw new AppError(
      413,
      'The picture is too large to preview',
      `${image.width} x ${image.height} pixels, the limit is ${MAX_PREVIEW_PIXELS / 1_000_000} megapixels`,
    );
  }

  res.setHeader('Content-Type', image.type);
  res.setHeader('Content-Length', String(data.length));
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Even a picture is somebody else's file: should a browser ever be pointed at
  // this URL itself, nothing in it may run or load anything
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.end(data);
}
