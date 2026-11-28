import prisma from '../../../lib/prisma';
import bcrypt from 'bcrypt';
import axios from 'axios';
import { env } from '../../../config/env';
import { signToken } from '../../../utils/jwt';
import { RegisterInput, LoginInput } from '../auth';
import { AppError } from '../../../utils/AppError';

export class AuthService {
  async register(params: RegisterInput) {
    const existing = await prisma.users.findUnique({
      where: { email: params.email.toLowerCase() },
    });
    if (existing) {
      throw new AppError('Email sudah terdaftar, silakan login', 409);
    }

    const hash = await bcrypt.hash(params.password, 10);

    const user = await prisma.users.create({
      data: {
        name: params.name,
        email: params.email.toLowerCase(),
        password_hash: hash,
        phone_number: params.phone_number || null,
        role: 'pelanggan',
      },
    });

    const token = signToken(user.id, user.role);

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phoneNumber: user.phone_number || '',
        createdAt: user.created_at,
        nuasamaPoint: user.nuasama_point,
      },
    };
  }

  async login(params: LoginInput) {
    const user = await prisma.users.findUnique({
      where: { email: params.email.toLowerCase() },
    });
    if (!user) {
      throw new AppError('Email atau password salah', 401);
    }
    if (!user.password_hash) {
      throw new AppError('Akun ini terdaftar via Google, silakan login dengan Google', 401);
    }

    const match = await bcrypt.compare(params.password, user.password_hash);
    if (!match) {
      throw new AppError('Email atau password salah', 401);
    }

    const token = signToken(user.id, user.role);

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phoneNumber: user.phone_number || '',
        createdAt: user.created_at,
        nuasamaPoint: user.nuasama_point,
      },
    };
  }

  async getMe(userId: string) {
    const user = await prisma.users.findUnique({ where: { id: userId } });
    if (!user) {
      throw new AppError('Pengguna tidak ditemukan', 401);
    }
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      phoneNumber: user.phone_number || '',
      createdAt: user.created_at,
      nuasamaPoint: user.nuasama_point,
    };
  }

  getGoogleAuthUrl(redirect?: string): string {
    const rootUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
    const redirectUri = env.GOOGLE_REDIRECT_URL || 'http://localhost:5000/api/auth/google/callback';
    const clientId = env.GOOGLE_CLIENT_ID || '';

    const options = {
      redirect_uri: redirectUri,
      client_id: clientId,
      access_type: 'offline',
      response_type: 'code',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/userinfo.email',
        'openid',
      ].join(' '),
      state: redirect || '/',
    };

    return `${rootUrl}?${new URLSearchParams(options).toString()}`;
  }

  async loginWithGoogleCallback(code: string) {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
      throw new AppError('Google OAuth belum dikonfigurasi di server', 500);
    }

    const tokenUrl = 'https://oauth2.googleapis.com/token';
    const redirectUri = env.GOOGLE_REDIRECT_URL || 'http://localhost:5000/api/auth/google/callback';

    const values = {
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    };

    let tokenRes;
    try {
      tokenRes = await axios.post(tokenUrl, new URLSearchParams(values).toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });
    } catch (error: any) {
      console.error('Google token exchange error:', error.response?.data || error.message);
      throw new AppError('Gagal menukar kode otorisasi dengan Google', 400);
    }

    const { access_token } = tokenRes.data;

    let profileRes;
    try {
      profileRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      });
    } catch (error: any) {
      console.error('Google profile fetch error:', error.response?.data || error.message);
      throw new AppError('Gagal mengambil data profil dari Google', 400);
    }

    const googleUser = profileRes.data;
    if (!googleUser.email) {
      throw new AppError('Akun Google tidak memiliki email publik', 400);
    }

    let user = await prisma.users.findFirst({
      where: {
        OR: [
          { google_id: googleUser.sub },
          { email: googleUser.email.toLowerCase() },
        ],
      },
    });

    if (user) {
      if (!user.google_id) {
        user = await prisma.users.update({
          where: { id: user.id },
          data: { google_id: googleUser.sub },
        });
      }
    } else {
      user = await prisma.users.create({
        data: {
          name: googleUser.name || 'Pengguna Google',
          email: googleUser.email.toLowerCase(),
          google_id: googleUser.sub,
          password_hash: null,
          role: 'pelanggan',
        },
      });
    }

    const token = signToken(user.id, user.role);

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phoneNumber: user.phone_number || '',
        createdAt: user.created_at,
        nuasamaPoint: user.nuasama_point,
      },
    };
  }

  async loginWithGoogleIdToken(idToken: string) {
    let tokenInfoRes;
    try {
      tokenInfoRes = await axios.get(`https://oauth2.googleapis.com/tokeninfo?id_token=${idToken}`);
    } catch (error: any) {
      throw new AppError('ID Token Google tidak valid atau telah kedaluwarsa', 401);
    }

    const payload = tokenInfoRes.data;
    if (env.GOOGLE_CLIENT_ID && payload.aud !== env.GOOGLE_CLIENT_ID) {
      throw new AppError('Audience ID Token Google tidak cocok', 401);
    }

    let user = await prisma.users.findFirst({
      where: {
        OR: [
          { google_id: payload.sub },
          { email: payload.email.toLowerCase() },
        ],
      },
    });

    if (user) {
      if (!user.google_id) {
        user = await prisma.users.update({
          where: { id: user.id },
          data: { google_id: payload.sub },
        });
      }
    } else {
      user = await prisma.users.create({
        data: {
          name: payload.name || 'Pengguna Google',
          email: payload.email.toLowerCase(),
          google_id: payload.sub,
          password_hash: null,
          role: 'pelanggan',
        },
      });
    }

    const token = signToken(user.id, user.role);

    return {
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        phoneNumber: user.phone_number || '',
        createdAt: user.created_at,
        nuasamaPoint: user.nuasama_point,
      },
    };
  }
}

export const authService = new AuthService();
