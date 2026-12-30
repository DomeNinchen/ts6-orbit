import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { config } from '../config.js';
import { authMiddleware } from '../middleware/auth.js';
import { AppError } from '../middleware/error-handler.js';
import { validatePassword } from '../utils/validate-password.js';
import { issueTokensForUser, sameLogin } from '../utils/issue-tokens.js';
import { recordWebEvent } from '../utils/connection-journal.js';
import { roleInfo } from '../utils/role-table.js';
import { encrypt, decrypt, decryptOrNull } from '../utils/crypto.js';
import { WITH_AVATAR_VERSION, avatarVersionOf, receiveAvatar, removeAvatar, saveAvatar } from '../utils/user-avatar.js';
import {
  generateTotpSecret, generateTotpQrCode, verifyTotpCode,
  generateRecoveryCodes, hashRecoveryCode, verifyRecoveryCode,
} from '../utils/totp.js';

const TOTP_TICKET_PURPOSE = '2fa-pending';
const TRUSTED_DEVICE_DAYS = 15;

export const authRoutes: Router = Router();

authRoutes.post('/login', async (req: Request, res: Response, next) => {
  try {
    const { username, password, deviceToken } = req.body;
    if (!username || !password) throw new AppError(400, 'Username and password required');

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { username }, include: WITH_AVATAR_VERSION });

    // Every refusal below answers the same way, whatever the reason - the
    // reason only goes into the connection journal, for the admin.
    if (!user) {
      recordWebEvent(req, { event: 'login', result: 'failure', reason: 'unknown-user', username });
      throw new AppError(401, 'Invalid credentials');
    }
    if (!user.enabled) {
      recordWebEvent(req, { event: 'login', result: 'failure', reason: 'disabled', username: user.username, userId: user.id });
      throw new AppError(401, 'Invalid credentials');
    }
    // SSO-only accounts (authProvider 'oidc') have no passwordHash at all -
    // there's nothing to compare against, so they simply can't use this route.
    if (!user.passwordHash) {
      recordWebEvent(req, { event: 'login', result: 'failure', reason: 'sso-account', username: user.username, userId: user.id });
      throw new AppError(401, 'Invalid credentials');
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      recordWebEvent(req, { event: 'login', result: 'failure', reason: 'wrong-password', username: user.username, userId: user.id });
      throw new AppError(401, 'Invalid credentials');
    }

    if (user.totpEnabled) {
      // A device that already completed a TOTP challenge recently doesn't need
      // to do it again on every login - it just needs a valid, unexpired token.
      if (deviceToken) {
        const trusted = await prisma.trustedDevice.findUnique({ where: { token: deviceToken } });
        if (trusted && trusted.userId === user.id && trusted.expiresAt > new Date()) {
          recordWebEvent(req, { event: 'login', result: 'success', reason: 'trusted-device', username: user.username, userId: user.id });
          const { accessToken, refreshToken } = await issueTokensForUser(prisma, user);
          res.json({
            accessToken, refreshToken,
            user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role, ...roleInfo(user.role), authProvider: user.authProvider, totpEnabled: user.totpEnabled, language: user.language, avatarVersion: avatarVersionOf(user.avatar) },
          });
          return;
        }
      }

      // Password checked out, but the second factor is still needed - hand back
      // a short-lived ticket identifying this half-completed login instead of tokens.
      const ticket = jwt.sign({ purpose: TOTP_TICKET_PURPOSE, userId: user.id }, config.jwtSecret, { expiresIn: '5m' });
      recordWebEvent(req, { event: 'login', result: 'success', reason: 'totp-required', username: user.username, userId: user.id });
      res.json({ requiresTotp: true, ticket });
      return;
    }

    recordWebEvent(req, { event: 'login', result: 'success', username: user.username, userId: user.id });
    const { accessToken, refreshToken } = await issueTokensForUser(prisma, user);

    res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        ...roleInfo(user.role),
        authProvider: user.authProvider,
        totpEnabled: user.totpEnabled,
        language: user.language,
        avatarVersion: avatarVersionOf(user.avatar),
      },
    });
  } catch (err) { next(err); }
});

authRoutes.post('/login/verify-totp', async (req: Request, res: Response, next) => {
  try {
    const { ticket, code, rememberDevice } = req.body;
    if (!ticket || !code) throw new AppError(400, 'Ticket and code required');

    let payload: any;
    try {
      payload = jwt.verify(ticket, config.jwtSecret);
    } catch {
      recordWebEvent(req, { event: 'totp', result: 'failure', reason: 'ticket-invalid' });
      throw new AppError(401, 'This login attempt has expired - please log in again');
    }
    if (payload.purpose !== TOTP_TICKET_PURPOSE) {
      recordWebEvent(req, { event: 'totp', result: 'failure', reason: 'ticket-invalid' });
      throw new AppError(401, 'Invalid ticket');
    }

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: payload.userId }, include: WITH_AVATAR_VERSION });
    if (!user || !user.enabled || !user.totpEnabled || !user.totpSecret) {
      recordWebEvent(req, {
        event: 'totp', result: 'failure', reason: user && !user.enabled ? 'disabled' : 'ticket-invalid',
        username: user?.username, userId: user?.id,
      });
      throw new AppError(401, 'Invalid credentials');
    }

    // A secret stored with another key (a database restored without it) cannot check app codes; recovery codes are hashed, not encrypted, and still work.
    const totpSecret = decryptOrNull(user.totpSecret, `The two-factor secret of user ${user.id}`, 'The user can sign in with a recovery code, or an admin can reset their two-factor authentication.');
    let ok = totpSecret !== null && await verifyTotpCode(totpSecret, code);
    let usedRecoveryCode = false;
    if (!ok) {
      // Not a valid TOTP code right now - maybe it's a one-time recovery code instead.
      const unused = await prisma.recoveryCode.findMany({ where: { userId: user.id, usedAt: null } });
      for (const rc of unused) {
        if (await verifyRecoveryCode(code, rc.codeHash)) {
          await prisma.recoveryCode.update({ where: { id: rc.id }, data: { usedAt: new Date() } });
          ok = true;
          usedRecoveryCode = true;
          break;
        }
      }
    }
    if (!ok) {
      recordWebEvent(req, { event: 'totp', result: 'failure', reason: 'wrong-code', username: user.username, userId: user.id });
      throw new AppError(401, 'Invalid code');
    }
    recordWebEvent(req, {
      event: 'totp', result: 'success', reason: usedRecoveryCode ? 'recovery-code' : undefined,
      username: user.username, userId: user.id,
    });

    const { accessToken, refreshToken } = await issueTokensForUser(prisma, user);

    let deviceToken: string | undefined;
    if (rememberDevice) {
      deviceToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + TRUSTED_DEVICE_DAYS);
      await prisma.trustedDevice.create({ data: { token: deviceToken, userId: user.id, expiresAt } });
    }

    res.json({
      accessToken,
      refreshToken,
      deviceToken,
      user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role, ...roleInfo(user.role), totpEnabled: user.totpEnabled, language: user.language, avatarVersion: avatarVersionOf(user.avatar) },
    });
  } catch (err) { next(err); }
});

authRoutes.post('/refresh', async (req: Request, res: Response, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) throw new AppError(400, 'Refresh token required');

    const prisma = req.app.locals.prisma;
    const stored = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      include: { user: true },
    });

    if (!stored) throw new AppError(401, 'Invalid refresh token');

    // H5: a rotated token stays stored (replacedBy set) until it expires, so presenting it again
    // is recognised. Only one party can hold the current token of a login: a used one coming back
    // means a copy is in other hands, so the whole login (family) ends - for the thief too, who
    // may hold the newer token. The web interface never sends a used token on its own: its tabs
    // refresh one at a time and share the result (api/client.ts).
    const reuse = async (): Promise<never> => {
      console.warn(`[SECURITY] Refresh token reuse detected for user ${stored.userId}. Ending that login.`);
      await prisma.refreshToken.deleteMany({ where: sameLogin(stored) });
      throw new AppError(401, 'Invalid refresh token');
    };
    if (stored.replacedBy !== null) await reuse();

    if (stored.expiresAt < new Date() || !stored.user.enabled) {
      await prisma.refreshToken.deleteMany({ where: sameLogin(stored) });
      throw new AppError(401, 'Invalid refresh token');
    }

    const newRefreshToken = crypto.randomBytes(64).toString('hex');
    const expiresAt = new Date(Date.now() + config.jwtRefreshExpiryMs);

    // Claimed with a conditional update: of two requests that read the row above before either
    // rotated it, only one wins - the other presented a token that is used by now.
    const claimed = await prisma.refreshToken.updateMany({
      where: { id: stored.id, replacedBy: null },
      data: { replacedBy: newRefreshToken },
    });
    if (claimed.count === 0) await reuse();

    await prisma.refreshToken.create({
      data: { token: newRefreshToken, userId: stored.userId, expiresAt, family: stored.family },
    });
    // Used tokens are only kept to recognise them; once expired they could not be used anyway
    await prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date() } } });

    const payload = { id: stored.user.id, username: stored.user.username, role: stored.user.role };
    const accessToken = jwt.sign(payload, config.jwtSecret, { expiresIn: config.jwtAccessExpiry } as jwt.SignOptions);

    res.json({ accessToken, refreshToken: newRefreshToken });
  } catch (err) { next(err); }
});

authRoutes.post('/logout', async (req: Request, res: Response, next) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) {
      const prisma = req.app.locals.prisma;
      // The whole login, including its used tokens
      const stored = await prisma.refreshToken.findUnique({ where: { token: refreshToken } });
      if (stored) await prisma.refreshToken.deleteMany({ where: sameLogin(stored) });
    }
    res.status(204).send();
  } catch (err) { next(err); }
});

authRoutes.get('/me', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id }, include: WITH_AVATAR_VERSION });
    if (!user) throw new AppError(404, 'User not found');

    res.json({
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        ...roleInfo(user.role),
        authProvider: user.authProvider,
        totpEnabled: user.totpEnabled,
        language: user.language,
        avatarVersion: avatarVersionOf(user.avatar),
      },
    });
  } catch (err) { next(err); }
});

authRoutes.put('/language', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const { language } = req.body;
    // Not an exact whitelist: the set of shipped locales grows independently
    // of the backend (a Crowdin sync PR can add one without touching this
    // file), so this only checks the shape of a language tag.
    if (language !== null && !/^[a-z]{2,3}(-[A-Z]{2})?$/.test(language)) {
      throw new AppError(400, 'Language must be a language code (e.g. "en", "de", "pt-BR") or null');
    }

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.update({ where: { id: req.user!.id }, data: { language } });

    res.json({ language: user.language });
  } catch (err) { next(err); }
});

// The signed-in user's own profile picture; an admin changes anybody's through /api/users.
authRoutes.put('/avatar', authMiddleware, receiveAvatar, async (req: Request, res: Response, next) => {
  try {
    res.json(await saveAvatar(req.app.locals.prisma, req.user!.id, req.file));
  } catch (err) { next(err); }
});

authRoutes.delete('/avatar', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    await removeAvatar(req.app.locals.prisma, req.user!.id);
    res.status(204).send();
  } catch (err) { next(err); }
});

// --- Two-factor authentication (TOTP) ---

authRoutes.post('/totp/setup', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) throw new AppError(404, 'User not found');
    if (user.totpEnabled) throw new AppError(400, '2FA is already enabled');

    const secret = generateTotpSecret();
    await prisma.user.update({ where: { id: user.id }, data: { totpSecret: encrypt(secret) } });

    const qrCodeDataUrl = await generateTotpQrCode(secret, user.username);
    res.json({ secret, qrCodeDataUrl });
  } catch (err) { next(err); }
});

authRoutes.post('/totp/verify-setup', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const { code } = req.body;
    if (!code) throw new AppError(400, 'Code required');

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !user.totpSecret) throw new AppError(400, 'Start setup first');
    if (user.totpEnabled) throw new AppError(400, '2FA is already enabled');

    const ok = await verifyTotpCode(decrypt(user.totpSecret), code);
    if (!ok) throw new AppError(400, 'Invalid code');

    await prisma.user.update({ where: { id: user.id }, data: { totpEnabled: true } });

    // Clear out any codes left over from an earlier, abandoned setup attempt.
    await prisma.recoveryCode.deleteMany({ where: { userId: user.id } });
    const codes = generateRecoveryCodes();
    await prisma.recoveryCode.createMany({
      data: await Promise.all(codes.map(async (c) => ({ userId: user.id, codeHash: await hashRecoveryCode(c) }))),
    });

    res.json({ recoveryCodes: codes });
  } catch (err) { next(err); }
});

authRoutes.post('/totp/disable', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const { password } = req.body;
    if (!password) throw new AppError(400, 'Current password required');

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !user.passwordHash) throw new AppError(404, 'User not found');

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) throw new AppError(401, 'Current password is incorrect');

    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id }, data: { totpEnabled: false, totpSecret: null } }),
      prisma.recoveryCode.deleteMany({ where: { userId: user.id } }),
      prisma.trustedDevice.deleteMany({ where: { userId: user.id } }),
    ]);

    res.status(204).send();
  } catch (err) { next(err); }
});

authRoutes.put('/password', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) throw new AppError(400, 'Both passwords required');

    const pwError = validatePassword(newPassword);
    if (pwError) throw new AppError(400, pwError);

    const prisma = req.app.locals.prisma;
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user) throw new AppError(404, 'User not found');
    if (!user.passwordHash) throw new AppError(400, 'This account signs in through single sign-on and has no password here');

    const valid = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!valid) throw new AppError(401, 'Current password is incorrect');

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });

    // Revoke all refresh tokens on password change
    await prisma.refreshToken.deleteMany({ where: { userId: user.id } });

    res.status(204).send();
  } catch (err) { next(err); }
});
