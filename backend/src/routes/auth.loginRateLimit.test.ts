import express from 'express';
import request from 'supertest';

const mockVerifyAccessToken = jest.fn();
const mockVerifyRefreshToken = jest.fn();
const mockSignAccessToken = jest.fn();
const mockSignRefreshToken = jest.fn();
const mockRevokeRefreshToken = jest.fn();
const mockIsRefreshTokenRevoked = jest.fn();
const mockCreateChallenge = jest.fn();
const mockVerifyChallenge = jest.fn();
const mockFindOrCreateUser = jest.fn();

jest.mock('../middleware/jwtAuth', () => ({
  verifyAccessToken: (...args: unknown[]) => mockVerifyAccessToken(...args),
  verifyRefreshToken: (...args: unknown[]) => mockVerifyRefreshToken(...args),
  signAccessToken: (...args: unknown[]) => mockSignAccessToken(...args),
  signRefreshToken: (...args: unknown[]) => mockSignRefreshToken(...args),
  revokeRefreshToken: (...args: unknown[]) => mockRevokeRefreshToken(...args),
  isRefreshTokenRevoked: (...args: unknown[]) => mockIsRefreshTokenRevoked(...args),
}));

jest.mock('../services/sep10', () => ({
  createChallenge: (...args: unknown[]) => mockCreateChallenge(...args),
  verifyChallenge: (...args: unknown[]) => mockVerifyChallenge(...args),
}));

jest.mock('../services/users', () => ({
  findOrCreateUser: (...args: unknown[]) => mockFindOrCreateUser(...args),
}));

import authRouter from './auth';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  return app;
}

const VALID_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

beforeEach(() => {
  jest.clearAllMocks();
  mockIsRefreshTokenRevoked.mockResolvedValue(false);
  mockSignAccessToken.mockReturnValue('access-token');
  mockSignRefreshToken.mockReturnValue('refresh-token');
  mockRevokeRefreshToken.mockResolvedValue(undefined);
});

describe('POST /auth/challenge', () => {
  it('returns a SEP-10 challenge for a valid address', async () => {
    mockCreateChallenge.mockResolvedValue({ transaction: 'challenge-xdr', networkPassphrase: 'Test SDF Network ; September 2015' });

    const res = await request(buildApp()).post('/auth/challenge').send({ address: VALID_ADDRESS });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ transaction: 'challenge-xdr', networkPassphrase: 'Test SDF Network ; September 2015' });
    expect(mockCreateChallenge).toHaveBeenCalledWith(VALID_ADDRESS);
  });

  it('rejects a missing address', async () => {
    const res = await request(buildApp()).post('/auth/challenge').send({});

    expect(res.status).toBe(400);
    expect(mockCreateChallenge).not.toHaveBeenCalled();
  });

  it('rejects an invalid address', async () => {
    const res = await request(buildApp()).post('/auth/challenge').send({ address: 'not-a-stellar-address' });

    expect(res.status).toBe(400);
    expect(mockCreateChallenge).not.toHaveBeenCalled();
  });
});

describe('POST /auth/response', () => {
  it('verifies the challenge and issues tokens', async () => {
    mockVerifyChallenge.mockResolvedValue({ address: VALID_ADDRESS });
    mockFindOrCreateUser.mockResolvedValue({ id: 'user-1', address: VALID_ADDRESS });

    const res = await request(buildApp()).post('/auth/response').send({ transaction: 'signed-xdr' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });
    expect(mockVerifyChallenge).toHaveBeenCalledWith('signed-xdr');
    expect(mockFindOrCreateUser).toHaveBeenCalledWith(VALID_ADDRESS);
  });

  it('rejects a missing transaction', async () => {
    const res = await request(buildApp()).post('/auth/response').send({});

    expect(res.status).toBe(400);
    expect(mockVerifyChallenge).not.toHaveBeenCalled();
  });

  it('rejects an invalid or expired challenge', async () => {
    mockVerifyChallenge.mockRejectedValue(new Error('invalid challenge'));

    const res = await request(buildApp()).post('/auth/response').send({ transaction: 'bad-xdr' });

    expect(res.status).toBe(401);
    expect(mockFindOrCreateUser).not.toHaveBeenCalled();
  });
});

describe('POST /auth/refresh', () => {
  it('rotates tokens for a valid refresh token', async () => {
    mockVerifyRefreshToken.mockReturnValue({ sub: 'user-1', address: VALID_ADDRESS });

    const res = await request(buildApp()).post('/auth/refresh').send({ refreshToken: 'valid-refresh' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: 'access-token', refreshToken: 'refresh-token' });
    expect(mockRevokeRefreshToken).toHaveBeenCalledWith('valid-refresh');
  });

  it('rejects a missing refresh token', async () => {
    const res = await request(buildApp()).post('/auth/refresh').send({});

    expect(res.status).toBe(400);
    expect(mockVerifyRefreshToken).not.toHaveBeenCalled();
  });

  it('rejects an invalid refresh token', async () => {
    mockVerifyRefreshToken.mockImplementation(() => {
      throw new Error('invalid token');
    });

    const res = await request(buildApp()).post('/auth/refresh').send({ refreshToken: 'bad-refresh' });

    expect(res.status).toBe(401);
    expect(mockRevokeRefreshToken).not.toHaveBeenCalled();
  });

  it('rejects a revoked refresh token', async () => {
    mockVerifyRefreshToken.mockReturnValue({ sub: 'user-1', address: VALID_ADDRESS });
    mockIsRefreshTokenRevoked.mockResolvedValue(true);

    const res = await request(buildApp()).post('/auth/refresh').send({ refreshToken: 'revoked-refresh' });

    expect(res.status).toBe(401);
    expect(mockSignAccessToken).not.toHaveBeenCalled();
  });
});

describe('POST /auth/logout', () => {
  it('revokes the refresh token', async () => {
    mockVerifyRefreshToken.mockReturnValue({ sub: 'user-1', address: VALID_ADDRESS });

    const res = await request(buildApp()).post('/auth/logout').send({ refreshToken: 'valid-refresh' });

    expect(res.status).toBe(204);
    expect(mockRevokeRefreshToken).toHaveBeenCalledWith('valid-refresh');
  });

  it('rejects a missing refresh token', async () => {
    const res = await request(buildApp()).post('/auth/logout').send({});

    expect(res.status).toBe(400);
    expect(mockRevokeRefreshToken).not.toHaveBeenCalled();
  });

  it('rejects an invalid refresh token', async () => {
    mockVerifyRefreshToken.mockImplementation(() => {
      throw new Error('invalid token');
    });

    const res = await request(buildApp()).post('/auth/logout').send({ refreshToken: 'bad-refresh' });

    expect(res.status).toBe(401);
    expect(mockRevokeRefreshToken).not.toHaveBeenCalled();
  });
});

describe('GET /auth/me', () => {
  it('returns the authenticated user', async () => {
    mockVerifyAccessToken.mockReturnValue({ sub: 'user-1', address: VALID_ADDRESS });

    const res = await request(buildApp()).get('/auth/me').set('Authorization', 'Bearer access-token');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 'user-1', address: VALID_ADDRESS });
  });

  it('rejects a missing Authorization header', async () => {
    const res = await request(buildApp()).get('/auth/me');

    expect(res.status).toBe(401);
    expect(mockVerifyAccessToken).not.toHaveBeenCalled();
  });

  it('rejects an invalid or expired access token', async () => {
    mockVerifyAccessToken.mockImplementation(() => {
      throw new Error('invalid token');
    });

    const res = await request(buildApp()).get('/auth/me').set('Authorization', 'Bearer bad-token');

    expect(res.status).toBe(401);
  });
});
