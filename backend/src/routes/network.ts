import { Router } from "express";
import { Horizon, SorobanRpc } from "@stellar/stellar-sdk";
import { config } from "../config";
import { TtlCache } from "../services/ttlCache";
import { fromStroops } from "../utils/stroops";

/** Network base fee in stroops; Horizon never accepts less per operation. */
export const BASE_FEE_STROOPS = 100n;
const FEE_CACHE_TTL_MS = 5_000;

export interface FeeEstimate {
  stroops: string;
  xlm: string;
}

export interface SorobanFeeEstimate {
  inclusionFee: FeeEstimate;
  resourceFee: FeeEstimate;
}

export interface NetworkFeesResponse {
  low: FeeEstimate;
  normal: FeeEstimate;
  high: FeeEstimate;
  ledgerCapacityUsage: string;
  source: "horizon" | "fallback";
  soroban?: {
    low: SorobanFeeEstimate;
    normal: SorobanFeeEstimate;
    high: SorobanFeeEstimate;
    source: "rpc" | "fallback";
  };
}

/** The subset of Horizon's /fee_stats response this route reads. */
export interface FeeStatsLike {
  last_ledger_base_fee: string;
  ledger_capacity_usage: string;
  fee_charged: { p10: string; p50: string; p90: string };
}

/** The subset of Soroban RPC's getFeeStats response this route reads. */
export interface SorobanFeeStatsLike {
  sorobanInclusionFee?: { p10: string; p50: string; p90: string };
  inclusionFee?: { p10: string; p50: string; p90: string };
  feeCharged?: { p10: string; p50: string; p90: string };
}

export type FeeStatsFetcher = () => Promise<FeeStatsLike>;
export type SorobanFeeStatsFetcher = () => Promise<SorobanFeeStatsLike>;

function tier(stroops: bigint): FeeEstimate {
  const fee = stroops < BASE_FEE_STROOPS ? BASE_FEE_STROOPS : stroops;
  return { stroops: fee.toString(), xlm: fromStroops(fee) };
}

/** Turn Horizon fee stats into the low/normal/high tiers documented in #13. */
export function toNetworkFees(stats: FeeStatsLike): NetworkFeesResponse {
  return {
    low: tier(BigInt(stats.fee_charged.p10)),
    normal: tier(BigInt(stats.fee_charged.p50)),
    high: tier(BigInt(stats.fee_charged.p90)),
    ledgerCapacityUsage: stats.ledger_capacity_usage,
    source: "horizon",
  };
}

/** Turn Soroban RPC fee stats into inclusion/resource fee tiers. */
export function toSorobanFees(stats: SorobanFeeStatsLike): NonNullable<NetworkFeesResponse["soroban"]> {
  const inclusion = stats.sorobanInclusionFee ?? stats.inclusionFee ?? stats.feeCharged;
  const resource = stats.feeCharged ?? inclusion;
  const pick = (p: "p10" | "p50" | "p90"): SorobanFeeEstimate => ({
    inclusionFee: tier(BigInt(inclusion?.[p] ?? BASE_FEE_STROOPS.toString())),
    resourceFee: tier(BigInt(resource?.[p] ?? BASE_FEE_STROOPS.toString())),
  });
  return {
    low: pick("p10"),
    normal: pick("p50"),
    high: pick("p90"),
    source: "rpc",
  };
}

export const FALLBACK_FEES: NetworkFeesResponse = {
  low: tier(BASE_FEE_STROOPS),
  normal: tier(BASE_FEE_STROOPS),
  high: tier(BASE_FEE_STROOPS),
  ledgerCapacityUsage: "0",
  source: "fallback",
};

const FALLBACK_SOROBAN_FEES: NonNullable<NetworkFeesResponse["soroban"]> = {
  low: { inclusionFee: tier(BASE_FEE_STROOPS), resourceFee: tier(BASE_FEE_STROOPS) },
  normal: { inclusionFee: tier(BASE_FEE_STROOPS), resourceFee: tier(BASE_FEE_STROOPS) },
  high: { inclusionFee: tier(BASE_FEE_STROOPS), resourceFee: tier(BASE_FEE_STROOPS) },
  source: "fallback",
};

function horizonFeeStats(): FeeStatsFetcher {
  const server = new Horizon.Server(config.HORIZON_URL, {
    allowHttp: config.HORIZON_URL.startsWith("http://"),
  });
  return () => server.feeStats();
}

function sorobanFeeStats(): SorobanFeeStatsFetcher {
  const server = new SorobanRpc.Server(config.SOROBAN_RPC_URL, {
    allowHttp: config.SOROBAN_RPC_URL.startsWith("http://"),
  });
  return () => server.getFeeStats();
}

/**
 * GET /api/v1/network/fees (#13, #438): p10/p50/p90 per-operation fees from
 * Horizon /fee_stats plus Soroban inclusion/resource fee percentiles from
 * RPC getFeeStats, cached for 5s. Falls back to the 100-stroop base fee
 * when the upstream is unreachable so the send flow can still build a
 * transaction.
 */
export function createNetworkRouter(
  fetchFeeStats: FeeStatsFetcher = horizonFeeStats(),
  fetchSorobanFeeStats: SorobanFeeStatsFetcher = sorobanFeeStats(),
): Router {
  const router = Router();
  const cache = new TtlCache<NetworkFeesResponse>(FEE_CACHE_TTL_MS);
  const sorobanCache = new TtlCache<NonNullable<NetworkFeesResponse["soroban"]>>(FEE_CACHE_TTL_MS);

  router.get("/fees", async (_req, res) => {
    let fees = cache.get("fees");
    if (!fees) {
      try {
        fees = toNetworkFees(await fetchFeeStats());
        cache.set("fees", fees);
      } catch {
        // Not cached, so the next request retries Horizon.
        fees = FALLBACK_FEES;
      }
    }

    let soroban = sorobanCache.get("soroban");
    if (!soroban) {
      try {
        soroban = toSorobanFees(await fetchSorobanFeeStats());
        sorobanCache.set("soroban", soroban);
      } catch {
        // Not cached, so the next request retries the RPC.
        soroban = FALLBACK_SOROBAN_FEES;
      }
    }

    res.set("Cache-Control", "public, max-age=5");
    res.json({ ...fees, soroban });
  });

  /**
   * GET /api/v1/network/info (#223): Current network identity, passphrase, and endpoints.
   */
  router.get("/info", (_req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json({
      network: config.STELLAR_NETWORK,
      networkPassphrase: config.NETWORK_PASSPHRASE,
      sorobanNetworkPassphrase: config.SOROBAN_NETWORK_PASSPHRASE,
      horizonUrl: config.HORIZON_URL,
      sorobanRpcUrl: config.SOROBAN_RPC_URL,
    });
  });

  return router;
}
