/**
 * Feature flags: lets a client ship a screen dark (hidden/disabled) until
 * the backend support it depends on is actually ready, instead of the
 * client having to hardcode knowledge of what this particular deployment
 * supports.
 *
 * There is no separate SDK package in this repo to publish a typed client
 * for (unlike, e.g., a monorepo with `sdk/typescript`) — `FeatureFlags`
 * below is the typed contract for `GET /api/v1/flags`; a future web/mobile
 * client (or SDK package, if one is added later) should import this type
 * rather than hand-rolling the key list.
 */

/**
 * Default flag values, reflecting what this backend can actually do
 * *today* — not aspirational toggles. Each comment says why it's on or
 * off by default.
 */
export const DEFAULT_FEATURE_FLAGS = {
  // POST /wallet/submit-multisig works end to end.
  multisig: true,
  // POST /wallet/fee-bump works end to end.
  feeBump: true,
  // POST /wallet/paths/strict-send and /paths/strict-receive work end to end.
  pathPayments: true,
  // Guardian recovery build endpoints exist in routes/contract.ts
  // (POST /contract/wallet/recovery/{initiate,approve,revoke-approval,
  // execute,cancel,config}/build) backed by the on-chain recovery flow.
  recovery: true,
  // routes/price.ts serves real quotes from PriceService (CoinGecko + DEX
  // consensus) via GET /price, /price/:asset and /price/:asset/history.
  priceOracle: true,
} as const satisfies Record<string, boolean>;

export type FeatureFlagName = keyof typeof DEFAULT_FEATURE_FLAGS;

/**
 * The backend routes each flag depends on, as `{ file, path }` pairs where
 * `file` is relative to `src/routes/` and `path` is the literal route string
 * registered in that router. A test asserts every entry still exists so a
 * flag can never advertise a feature whose route was removed or renamed.
 */
export const FEATURE_FLAG_ROUTES: Record<FeatureFlagName, ReadonlyArray<{ file: string; path: string }>> = {
  multisig: [{ file: "wallet.ts", path: "/submit-multisig" }],
  feeBump: [{ file: "wallet.ts", path: "/fee-bump" }],
  pathPayments: [
    { file: "wallet.ts", path: "/paths/strict-send" },
    { file: "wallet.ts", path: "/paths/strict-receive" },
  ],
  recovery: [
    { file: "contract.ts", path: "/wallet/recovery/initiate/build" },
    { file: "contract.ts", path: "/wallet/recovery/approve/build" },
    { file: "contract.ts", path: "/wallet/recovery/execute/build" },
    { file: "contract.ts", path: "/wallet/recovery/cancel/build" },
  ],
  priceOracle: [
    { file: "price.ts", path: "/:asset" },
    { file: "price.ts", path: "/:asset/history" },
  ],
};
export type FeatureFlags = Record<FeatureFlagName, boolean>;

/**
 * Parses the `FEATURE_FLAGS` env var (`name:true,other:false`) into
 * overrides on top of `DEFAULT_FEATURE_FLAGS`. Unknown flag names are
 * ignored (not merged in) — the response shape must stay exactly the
 * known, typed flag set, since that's the contract clients are typed
 * against; a typo in the env var should not silently appear as a new flag
 * a client has no type for. A malformed pair (missing `:`, or a value
 * that isn't literally `true`/`false`) is also ignored rather than
 * thrown — a bad env var should degrade to defaults, not crash startup.
 */
export function parseFeatureFlagOverrides(raw: string | undefined): Partial<FeatureFlags> {
  if (!raw) return {};

  const overrides: Partial<FeatureFlags> = {};

  for (const pair of raw.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;

    const separatorIndex = trimmed.indexOf(":");
    if (separatorIndex === -1) continue;

    const name = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim().toLowerCase();

    if (!(name in DEFAULT_FEATURE_FLAGS)) continue;
    if (value !== "true" && value !== "false") continue;

    overrides[name as FeatureFlagName] = value === "true";
  }

  return overrides;
}

export function resolveFeatureFlags(rawEnvValue: string | undefined): FeatureFlags {
  return { ...DEFAULT_FEATURE_FLAGS, ...parseFeatureFlagOverrides(rawEnvValue) };
}
