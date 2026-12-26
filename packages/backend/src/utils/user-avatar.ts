import type { RequestHandler } from 'express';
import multer from 'multer';
import { USER_AVATAR_MAX_BYTES, type UserAvatarRef } from '@ts6/common';
import type { PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../middleware/error-handler.js';
import { detectImageType } from '../routes/icons.routes.js';
import { MAX_PREVIEW_PIXELS, sniffImage } from './image-sniff.js';

// The profile pictures of the web interface's users (#679).

const ALLOWED_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

// Every signed-in user gets here, and multer keeps text fields in memory without a limit on their number: none allowed.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: USER_AVATAR_MAX_BYTES, files: 1, fields: 0 } }).single('file');

/** Takes the uploaded file into memory, up to the size limit. */
export const receiveAvatar: RequestHandler = (req, res, next) => {
  upload(req, res, (err: unknown) => {
    const tooLarge = err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
    next(tooLarge ? new AppError(413, 'The picture is larger than 1 MB', undefined, 'AVATAR_TOO_LARGE') : err);
  });
};

/** The type found in the bytes; what the browser says about the file and its name do not count. */
function checkedType(data: Buffer): string {
  const found = detectImageType(data);
  if (found && !ALLOWED_TYPES.includes(found)) {
    throw new AppError(400, 'A profile picture must be PNG, JPEG or WebP', found.slice('image/'.length).split('+')[0].toUpperCase(), 'AVATAR_TYPE');
  }
  const image = sniffImage(data);
  if (!image || !ALLOWED_TYPES.includes(image.type)) {
    throw new AppError(400, 'The file is not a readable PNG, JPEG or WebP picture', undefined, 'AVATAR_UNREADABLE');
  }
  // Other users' browsers unpack it: a few hundred KB can declare gigabytes of pixels.
  if (image.width * image.height > MAX_PREVIEW_PIXELS) {
    throw new AppError(400, 'The picture has too many pixels', `${image.width} x ${image.height}`, 'AVATAR_TOO_MANY_PIXELS');
  }
  return image.type;
}

export async function saveAvatar(prisma: PrismaClient, userId: number, file: Express.Multer.File | undefined): Promise<{ avatarVersion: number }> {
  if (!file) throw new AppError(400, 'No file uploaded');
  const picture = { data: new Uint8Array(file.buffer), mimeType: checkedType(file.buffer) };
  const { updatedAt } = await prisma.userAvatar.upsert({
    where: { userId }, create: { userId, ...picture }, update: picture, select: { updatedAt: true },
  });
  return { avatarVersion: updatedAt.getTime() };
}

export async function removeAvatar(prisma: PrismaClient, userId: number): Promise<void> {
  await prisma.userAvatar.deleteMany({ where: { userId } });
}

/** The id in the address, or one that no account has: a number too large for the database would be an error 500. */
export function userIdParam(value: unknown): number {
  const id = /^\d+$/.test(String(value)) ? Number(value) : 0;
  return Number.isSafeInteger(id) ? id : 0;
}

/** For a query of User: reads what the version needs and leaves the picture where it is. */
export const WITH_AVATAR_VERSION = { avatar: { select: { updatedAt: true } } } as const;

/** What the interface gets instead of the picture: changes with it and is part of its address. Null without one. */
export const avatarVersionOf = (avatar: { updatedAt: Date } | null | undefined): number | null => avatar?.updatedAt.getTime() ?? null;

/** Who a row names: the account's id where the row keeps it, otherwise the username and when that was written. */
type RowUser = { id: number | null } | { name: string | null; at: Date | string | null };

/**
 * Adds `userAvatar` to the rows whose user has a picture, asking once for all of them; every other row stays as it is.
 * A deleted account's name can be taken again, so a name only counts for an account that is older than the row.
 * shortcut: an older account renamed to such a name gets its picture on those rows; keep the id with the row if that ever matters.
 */
export async function withAvatars<T extends object>(prisma: PrismaClient, rows: T[], userOf: (row: T) => RowUser): Promise<(T & { userAvatar?: UserAvatarRef })[]> {
  const users = rows.map(userOf);
  const ids = new Set(users.flatMap((u) => ('id' in u && u.id !== null ? [u.id] : [])));
  const names = new Set(users.flatMap((u) => ('name' in u && u.name !== null ? [u.name] : [])));
  if (ids.size + names.size === 0) return rows;
  const found = await prisma.userAvatar.findMany({
    where: { OR: [{ userId: { in: [...ids] } }, { user: { username: { in: [...names] } } }] },
    select: { userId: true, updatedAt: true, user: { select: { username: true, createdAt: true } } },
  });
  return rows.map((row, i) => {
    const u = users[i];
    const avatar = found.find((a) => ('id' in u ? a.userId === u.id : a.user.username === u.name && u.at !== null && a.user.createdAt <= new Date(u.at)));
    return avatar ? { ...row, userAvatar: { userId: avatar.userId, version: avatar.updatedAt.getTime() } } : row;
  });
}
