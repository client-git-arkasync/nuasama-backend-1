import { Request, Response, NextFunction } from 'express';
import { authService } from '../service/auth.service';
import { registerSchema, loginSchema, googleAuthSchema } from '../auth';
import { AppError } from '../../../utils/AppError';
import { env } from '../../../config/env';

export class AuthController {
  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const result = registerSchema.safeParse(req.body);
      if (!result.success) {
        throw new AppError('Data tidak lengkap atau tidak valid: ' + result.error.errors[0].message, 400);
      }
      const data = await authService.register(result.data);
      res.status(201).json({ status: 'success', data });
    } catch (err) {
      next(err);
    }
  }

  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const result = loginSchema.safeParse(req.body);
      if (!result.success) {
        throw new AppError('Email dan password wajib diisi', 400);
      }
      const data = await authService.login(result.data);
      res.status(200).json({ status: 'success', data });
    } catch (err) {
      next(err);
    }
  }

  redirectToGoogle(req: Request, res: Response, next: NextFunction) {
    try {
      const redirect = req.query.redirect as string;
      const url = authService.getGoogleAuthUrl(redirect);
      res.redirect(url);
    } catch (err) {
      next(err);
    }
  }

  async googleCallback(req: Request, res: Response, next: NextFunction) {
    try {
      const { code, state, error } = req.query;
      const frontendBase = env.CORS_ALLOWED_ORIGINS?.split(',')[0] || 'http://localhost:3000';
      const targetRedirect = (state as string) || '/';

      if (error) {
        return res.redirect(`${frontendBase}/auth/login?error=${encodeURIComponent(String(error))}`);
      }

      if (!code || typeof code !== 'string') {
        return res.redirect(`${frontendBase}/auth/login?error=Kode+otorisasi+Google+tidak+ditemukan`);
      }

      const result = await authService.loginWithGoogleCallback(code);

      res.redirect(
        `${frontendBase}/auth/callback?token=${result.token}&redirect=${encodeURIComponent(targetRedirect)}`
      );
    } catch (err: any) {
      const frontendBase = env.CORS_ALLOWED_ORIGINS?.split(',')[0] || 'http://localhost:3000';
      res.redirect(`${frontendBase}/auth/login?error=${encodeURIComponent(err.message || 'Login dengan Google gagal')}`);
    }
  }

  async loginWithGoogle(req: Request, res: Response, next: NextFunction) {
    try {
      const result = googleAuthSchema.safeParse(req.body);
      if (!result.success) {
        throw new AppError('ID token Google wajib diisi', 400);
      }
      const data = await authService.loginWithGoogleIdToken(result.data.id_token);
      res.status(200).json({ status: 'success', data });
    } catch (err) {
      next(err);
    }
  }

  async me(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) throw new AppError('Tidak terautentikasi', 401);
      const data = await authService.getMe(req.user.userId);
      res.status(200).json({ status: 'success', data });
    } catch (err) {
      next(err);
    }
  }

  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      // JWT is stateless on backend, we just send OK for frontend to clear its local storage/cookies
      res.status(200).json({ status: 'success', message: 'Logged out successfully' });
    } catch (err) {
      next(err);
    }
  }
}

export const authController = new AuthController();
