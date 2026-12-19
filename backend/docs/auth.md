# Auth Routes

This document describes the authentication routes in `backend/src/routes/auth.ts` and the JWT middleware in `backend/src/middleware/jwtAuth.ts`.

## Endpoints

### `GET /api/auth/challenge`

Issues a SEP-10 challenge transaction for the supplied Stellar account.

- **Query:** `account` (required, valid Stellar public key)
- **Success:** `200` with the challenge transaction XDR
- **Negative cases:** missing `account` (`400`), malformed/invalid account (`400`)

### `POST /api/auth/response`

Verifies a signed SEP-10 challenge and issues access/refresh tokens.

- **Body:** signed challenge transaction XDR
- **Success:** `200` with access token, refresh token, and user profile
- **Negative cases:** missing/invalid transaction (`400`), invalid signature (`401`), expired or unknown challenge (`401`)

### `POST /api/auth/refresh`

Exchanges a valid refresh token for a new access token.

- **Body:** `refreshToken`
- **Success:** `200` with a new access token
- **Negative cases:** missing token (`400`), invalid/expired/revoked token (`401`)

### `POST /api/auth/logout`

Revokes the caller's refresh token.

- **Auth:** requires a valid access token (`Authorization: Bearer <token>`)
- **Success:** `200`
- **Negative cases:** missing/invalid/expired access token (`401`)

### `GET /api/auth/me`

Returns the authenticated user's profile.

- **Auth:** requires a valid access token
- **Success:** `200` with the user profile
- **Negative cases:** missing/invalid/expired access token (`401`)

## JWT middleware

`jwtAuth` validates the `Authorization: Bearer <token>` header, verifies the token signature and expiry, and attaches the decoded user to the request. Requests with a missing, malformed, invalid, or expired token are rejected with `401` using the shared error envelope.

## Test coverage

Auth route tests live alongside the existing `auth.loginRateLimit.test.ts` and cover:

- SEP-10 challenge and response (happy path + negative cases)
- Refresh, logout, and me handlers (happy path + negative cases)
- JWT middleware rejection of missing, invalid, and expired tokens
