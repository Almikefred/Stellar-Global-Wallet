/**
 * Token contract ids for spend limits (#173).
 *
 * The globe-wallet contract keys spend limits and daily-spent records by the
 * token *contract* id that `send` moves, not by a display code. Classic
 * Stellar assets are moved through their Stellar Asset Contract (SAC), whose
 * id is deterministic: derive it here instead of trusting a caller-supplied
 * code.
 */
import { Asset, StrKey } from "@stellar/stellar-sdk";

/** SAC contract id (`C...`) for a classic asset. `issuer` omitted/null = native XLM. */
export function sacTokenId(code: string, issuer: string | null | undefined, networkPassphrase: string): string {
  const asset = issuer ? new Asset(code, issuer) : Asset.native();
  return asset.contractId(networkPassphrase);
}

/** True for a well-formed contract id (`C...` strkey). */
export function isTokenId(value: unknown): value is string {
  return typeof value === "string" && StrKey.isValidContract(value);
}

/** Minimal RPC surface needed to simulate a read-only contract call. */
export interface TokenRpcClient {
  simulateTransaction(tx: unknown): Promise<{ result?: { retval?: unknown }; error?: string }>;
}

/** SEP-41 token metadata read from the contract. */
export interface TokenMetadata {
  name: string;
  decimals: number;
}

/** Options for the token read helpers. */
export interface TokenReadOptions {
  /** RPC client used to simulate the read-only contract call. */
  rpc: TokenRpcClient;
  /** Optional cache TTL in milliseconds (default: 60_000). */
  cacheTtlMs?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const metadataCache = new Map<string, CacheEntry<TokenMetadata>>();
const balanceCache = new Map<string, CacheEntry<string>>();

function cacheKey(contractId: string, account?: string): string {
  return account ? `${contractId}:${account}` : contractId;
}

function readCache<T>(cache: Map<string, CacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeCache<T>(cache: Map<string, CacheEntry<T>>, key: string, value: T, ttlMs: number): void {
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/** Clear all cached token metadata and balances. */
export function clearTokenCache(): void {
  metadataCache.clear();
  balanceCache.clear();
}

function extractRetval(result: { result?: { retval?: unknown }; error?: string }): unknown {
  if (result.error) {
    throw new Error(`Token read failed: ${result.error}`);
  }
  return result.result?.retval;
}

function retvalToString(retval: unknown): string {
  if (typeof retval === "string") return retval;
  if (retval && typeof retval === "object" && "toString" in retval) {
    return String(retval);
  }
  throw new Error("Unexpected token read result");
}

function retvalToNumber(retval: unknown): number {
  if (typeof retval === "number") return retval;
  if (typeof retval === "string") return Number(retval);
  if (retval && typeof retval === "object" && "toString" in retval) {
    return Number(String(retval));
  }
  throw new Error("Unexpected token metadata result");
}

/** Read SEP-41 token metadata (`name` and `decimals`) via RPC simulation, with caching. */
export async function getTokenMetadata(contractId: string, options: TokenReadOptions): Promise<TokenMetadata> {
  if (!isTokenId(contractId)) {
    throw new Error(`Invalid token contract id: ${contractId}`);
  }
  const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const key = cacheKey(contractId);
  const cached = readCache(metadataCache, key);
  if (cached) return cached;

  const [nameResult, decimalsResult] = await Promise.all([
    options.rpc.simulateTransaction({ contractId, method: "name" }),
    options.rpc.simulateTransaction({ contractId, method: "decimals" }),
  ]);
  const metadata: TokenMetadata = {
    name: retvalToString(extractRetval(nameResult)),
    decimals: retvalToNumber(extractRetval(decimalsResult)),
  };
  writeCache(metadataCache, key, metadata, ttlMs);
  return metadata;
}

/** Read the SEP-41 token `name` via RPC simulation, with caching. */
export async function getTokenName(contractId: string, options: TokenReadOptions): Promise<string> {
  return (await getTokenMetadata(contractId, options)).name;
}

/** Read the SEP-41 token `decimals` via RPC simulation, with caching. */
export async function getTokenDecimals(contractId: string, options: TokenReadOptions): Promise<number> {
  return (await getTokenMetadata(contractId, options)).decimals;
}

/** Read the raw SEP-41 `balance` (base units, as a string) for an account, with caching. */
export async function getTokenBalance(contractId: string, account: string, options: TokenReadOptions): Promise<string> {
  if (!isTokenId(contractId)) {
    throw new Error(`Invalid token contract id: ${contractId}`);
  }
  const ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const key = cacheKey(contractId, account);
  const cached = readCache(balanceCache, key);
  if (cached !== undefined) return cached;

  const result = await options.rpc.simulateTransaction({ contractId, method: "balance", args: [account] });
  const balance = retvalToString(extractRetval(result));
  writeCache(balanceCache, key, balance, ttlMs);
  return balance;
}

/**
 * Normalise a raw base-unit balance string using the token's decimals.
 *
 * Returns a plain decimal string (no grouping) with trailing fractional zeros
 * trimmed, e.g. `"1234500"` with 7 decimals -> `"0.12345"`.
 */
export function formatTokenBalance(rawBalance: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0) {
    throw new Error(`Invalid token decimals: ${decimals}`);
  }
  const trimmed = rawBalance.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Invalid token balance: ${rawBalance}`);
  }
  const negative = trimmed.startsWith("-");
  const digits = negative ? trimmed.slice(1) : trimmed;
  if (decimals === 0) {
    return `${negative ? "-" : ""}${digits}`;
  }
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, padded.length - decimals);
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, "");
  const body = fraction ? `${whole}.${fraction}` : whole;
  return `${negative ? "-" : ""}${body}`;
}

/** Read and format a SEP-41 token balance using the token's decimals. */
export async function getFormattedTokenBalance(
  contractId: string,
  account: string,
  options: TokenReadOptions,
): Promise<string> {
  const [raw, decimals] = await Promise.all([
    getTokenBalance(contractId, account, options),
    getTokenDecimals(contractId, options),
  ]);
  return formatTokenBalance(raw, decimals);
}
