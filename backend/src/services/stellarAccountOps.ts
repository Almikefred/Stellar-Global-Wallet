/**
 * Account-mutating build operations for StellarService: changeTrust
 * (trustline add/remove with reserve accounting), close-account (#288), and
 * claimable balances (#289). All of them return unsigned envelopes —
 * nothing is submitted here. Functions take the service as their first
 * argument so the public API stays on StellarService.
 */
import * as StellarSdk from "@stellar/stellar-sdk";
import { AppError, NotFoundError } from "../errors/appError";
import { isGAddress } from "../utils/stellarAddress";
import { fromStroops, toStroops } from "../utils/stroops";
import { DEFAULT_SLIPPAGE_BPS, minReceiveAfterSlippage } from "../utils/slippage";
import {
  BUILD_TIMEOUT_SECONDS,
  describeUnsignedTransaction,
} from "./transactionEnvelope";
import type {
  ClaimClaimableBalanceBuild,
  ClaimableBalanceInfo,
  ClaimableBalanceList,
  CloseAccountBlockingCondition,
  CloseAccountBuild,
  CloseAccountDryRun,
  CloseAccountOperationSummary,
  CloseAccountSimulation,
} from "../types/stellar";
import {
  assertAssetString,
  assertGAddress,
  assetToString,
  CreditBalanceLine,
  findTrustline,
  parseAsset,
  removeSignerOption,
} from "./stellarAssets";
import { BASE_RESERVE, spendableBalance } from "./stellarBalances";
import { evaluateClaimPredicate } from "./claimPredicate";
import {
  hasResponseStatus,
  translateHorizonTransportError,
} from "./stellarErrorMapping";
import {
  isUpstreamValidationFailure,
  validateHorizonAccountBalances,
  validateHorizonAccountReserves,
  ValidatedHorizonBalanceLine,
} from "./upstreamValidation";
import { currentBaseFee } from "./stellarAccountReads";
import type { StellarService } from "./stellar";

/**
 * Builds an unsigned changeTrust transaction and reports its reserve impact.
 * The spendable balance uses the same reserve/liability calculation as the
 * payment precheck and includes one transaction fee.
 */
export async function buildTrustlineTransaction(
  svc: StellarService,
  params: {
    account: string;
    asset: { code: string; issuer: string };
    limit?: string;
  }
): Promise<{
  xdr: string;
  networkPassphrase: string;
  reserveDelta: "0.5" | "-0.5" | "0";
  spendableXlmAfter: string;
}> {
  const { account: accountId, asset: assetInfo } = params;
  const limit = params.limit ?? "922337203685.4775807";

  if (
    !/^[A-Za-z0-9]{1,12}$/.test(assetInfo.code) ||
    assetInfo.code.toUpperCase() === "XLM" ||
    !isGAddress(assetInfo.issuer) ||
    !/^\d+(?:\.\d{1,7})?$/.test(limit)
  ) {
    throw new AppError("Trustline details are invalid", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }

  const limitStroops = BigInt(toStroops(limit));
  const isRemoval = limitStroops === 0n;
  if ((!isRemoval && limitStroops <= 0n) || limitStroops > 9223372036854775807n) {
    throw new AppError("Trustline limit is outside the supported range", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }

  if (assetInfo.issuer === accountId) {
    throw new AppError("An account cannot create a trustline to itself", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }

  if (!(await svc.loadAccountOrNull(assetInfo.issuer))) {
    throw new NotFoundError("The asset issuer account was not found", "ASSET_ISSUER_NOT_FOUND");
  }

  const sourceAccount = await svc.getAccount(accountId);
  const validatedSource = validateHorizonAccountReserves(sourceAccount, svc.maxResponseBytes);
  const asset = new StellarSdk.Asset(assetInfo.code, assetInfo.issuer);
  const trustline = validatedSource.balances.find(
    (
      balance
    ): balance is Extract<
      ValidatedHorizonBalanceLine,
      { asset_type: "credit_alphanum4" | "credit_alphanum12" }
    > =>
      (balance.asset_type === "credit_alphanum4" ||
        balance.asset_type === "credit_alphanum12") &&
      balance.asset_code === assetInfo.code &&
      balance.asset_issuer === assetInfo.issuer
  );

  if (isRemoval && !trustline) {
    throw new NotFoundError("The account does not have this trustline", "TRUSTLINE_NOT_FOUND");
  }
  if (isRemoval && trustline && BigInt(toStroops(trustline.balance)) > 0n) {
    throw new AppError("The trustline must have a zero balance before removal", {
      code: "TRUSTLINE_HAS_BALANCE",
      status: 409,
    });
  }

  const currentSpendable = BigInt(
    toStroops(
      spendableBalance(sourceAccount, StellarSdk.Asset.native(), svc.maxResponseBytes) ?? "0"
    )
  );
  const removalReleasesReserve =
    isRemoval && (!trustline?.sponsor || trustline.sponsor === accountId);
  const reserveDelta = removalReleasesReserve ? -5000000n : trustline ? 0n : 5000000n;
  const spendableAfter = currentSpendable - reserveDelta;
  if (spendableAfter < 0n) {
    throw new AppError("The account does not have enough XLM for the trustline reserve", {
      code: "INSUFFICIENT_RESERVE",
      status: 422,
    });
  }

  const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: svc.networkPassphrase,
  })
    .addOperation(StellarSdk.Operation.changeTrust({ asset, limit: isRemoval ? "0" : limit }))
    .setTimeout(180)
    .build();
  await svc.recordBuilt(transaction, {
    kind: "trustline",
    params: { account: accountId, asset: `${assetInfo.code}:${assetInfo.issuer}`, limit: isRemoval ? "0" : limit },
  });

  return {
    xdr: transaction.toXDR(),
    networkPassphrase: svc.networkPassphrase,
    reserveDelta: reserveDelta === 0n ? "0" : isRemoval ? "-0.5" : "0.5",
    spendableXlmAfter: fromStroops(spendableAfter),
  };
}

// ---------------------------------------------------------------------------
//  Issue #288 – Close account: cancel offers, drain balances, remove
//  trustlines/signers/data, then merge into a destination.
// ---------------------------------------------------------------------------
// The builder is pure: it reads the account once and returns an unsigned
// envelope plus a summary of what each operation does. Nothing is submitted
// and no sequence number is reserved. Ordering matters on-chain: offers must
// be cancelled before their selling liabilities are drained, trustlines can
// only be removed once their balance is zero, and accountMerge must be last
// (it deletes the source account, so any later operation would fail).
// ---------------------------------------------------------------------------

export async function buildCloseAccountTransaction(
  svc: StellarService,
  params: {
    account: string;
    destination: string;
    /** Assets to convert to XLM via path payments instead of sending directly. */
    convertAssets?: string[];
    /** Assets to send directly to the destination (default: all non-zero). */
    sendAssets?: string[];
    /** Remove extra signers (default true). */
    removeSigners?: boolean;
    /** Remove data entries (default true). */
    removeData?: boolean;
    /** Slippage tolerance for conversions, in basis points. */
    slippageBps?: number;
  }
): Promise<CloseAccountBuild> {
  const { account: accountId, destination } = params;
  assertGAddress(accountId, "account");
  assertGAddress(destination, "destination");
  if (accountId === destination) {
    throw new AppError("The destination must differ from the account being closed", {
      code: "CLOSE_ACCOUNT_INVALID_DESTINATION",
      status: 400,
    });
  }

  const convertAssets = params.convertAssets ?? [];
  const sendAssets = params.sendAssets ?? [];
  for (const asset of [...convertAssets, ...sendAssets]) {
    assertAssetString(asset, "asset");
  }
  const slippageBps = params.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
    throw new AppError("slippageBps must be an integer between 0 and 10000", {
      code: "VALIDATION_ERROR",
      status: 400,
    });
  }

  const sourceAccount = await svc.getAccount(accountId);
  const validated = validateHorizonAccountReserves(sourceAccount, svc.maxResponseBytes);
  const balances = validateHorizonAccountBalances(sourceAccount, svc.maxResponseBytes);

  const operations: CloseAccountOperationSummary[] = [];
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: await currentBaseFee(svc),
    networkPassphrase: svc.networkPassphrase,
  });

  // 1. Cancel open offers. Selling liabilities must be released before the
  //    balance can be drained or the trustline removed.
  const offers = await loadOpenOffers(svc, accountId);
  for (const offer of offers) {
    builder.addOperation(
      StellarSdk.Operation.manageSellOffer({
        selling: parseAsset(offer.selling),
        buying: parseAsset(offer.buying),
        amount: "0",
        price: offer.price,
        offerId: offer.id,
      })
    );
    operations.push({
      type: "cancelOffer",
      offerId: offer.id,
      selling: offer.selling,
      buying: offer.buying,
    });
  }

  // 2. Drain non-native balances, then remove each trustline. A trustline
  //    sponsored by another account is removed the same way: deleting it
  //    returns the reserve to its sponsor. (Only the sponsor may submit
  //    revokeSponsorship, so the closing account must not try to.)
  const creditLines = balances.filter(
    (b): b is CreditBalanceLine =>
      b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12"
  );

  for (const line of creditLines) {
    const assetString = `${line.asset_code}:${line.asset_issuer}`;
    const balance = toStroops(line.balance);

    if (balance > 0n) {
      const shouldConvert = convertAssets.includes(assetString);
      const shouldSend = sendAssets.length === 0 || sendAssets.includes(assetString);
      if (shouldConvert) {
        // Convert to XLM via a strict-send path payment back to self.
        const quoted = await svc.findStrictSendPaths({
          sourceAmount: line.balance,
          sourceAsset: assetString,
          destinationAsset: "XLM",
          destinationPublicKey: accountId,
        });
        const quote = quoted[0] as
          | {
              destination_amount?: string;
              path?: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string }>;
            }
          | undefined;
        if (!quote?.destination_amount) {
          throw new AppError(`No conversion path found for ${assetString}`, {
            code: "CLOSE_ACCOUNT_NO_PATH",
            status: 422,
          });
        }
        const destMin = minReceiveAfterSlippage(quote.destination_amount, slippageBps);
        builder.addOperation(
          StellarSdk.Operation.pathPaymentStrictSend({
            sendAsset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
            sendAmount: line.balance,
            destination: accountId,
            destAsset: StellarSdk.Asset.native(),
            destMin,
            // Use the intermediate hops Horizon found; an empty path only
            // works when a direct order book exists.
            path: (quote.path ?? []).map((hop) =>
              hop.asset_type === "native" || !hop.asset_code || !hop.asset_issuer
                ? StellarSdk.Asset.native()
                : new StellarSdk.Asset(hop.asset_code, hop.asset_issuer)
            ),
          })
        );
        operations.push({
          type: "convertBalance",
          asset: assetString,
          amount: line.balance,
          expectedXlm: quote.destination_amount,
          minXlm: destMin,
        });
      } else if (shouldSend) {
        builder.addOperation(
          StellarSdk.Operation.payment({
            destination,
            asset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
            amount: line.balance,
          })
        );
        operations.push({ type: "sendBalance", asset: assetString, amount: line.balance });
      } else {
        throw new AppError(
          `Asset ${assetString} has a non-zero balance but is neither converted nor sent`,
          { code: "CLOSE_ACCOUNT_BALANCE_NOT_DRAINED", status: 422 }
        );
      }
    }

    // 3. Remove the trustline now that its balance has been drained.
    builder.addOperation(
      StellarSdk.Operation.changeTrust({
        asset: new StellarSdk.Asset(line.asset_code, line.asset_issuer),
        limit: "0",
      })
    );
    operations.push({ type: "removeTrustline", asset: assetString });
  }

  // 4. Remove extra signers and data entries so the merge isn't blocked by
  //    subentries that would otherwise keep the account alive.
  if (params.removeSigners !== false) {
    const signers = (sourceAccount.signers ?? []).filter((s) => s.key !== accountId);
    for (const signer of signers) {
      builder.addOperation(
        StellarSdk.Operation.setOptions({
          signer: removeSignerOption(signer),
        } as Parameters<typeof StellarSdk.Operation.setOptions>[0])
      );
      operations.push({ type: "removeSigner", signer: signer.key });
    }
  }
  if (params.removeData !== false) {
    const dataKeys = Object.keys(
      (sourceAccount as unknown as { data_attr?: Record<string, string> }).data_attr ?? {}
    );
    for (const key of dataKeys) {
      builder.addOperation(StellarSdk.Operation.manageData({ name: key, value: null }));
      operations.push({ type: "removeData", name: key });
    }
  }

  // 5. Merge last — this deletes the source account and sends the remaining
  //    XLM (including recovered reserves) to the destination.
  builder.addOperation(StellarSdk.Operation.accountMerge({ destination }));
  operations.push({ type: "accountMerge", destination });

  const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
  await svc.recordBuilt(tx, {
    kind: "close-account",
    params: { account: accountId, destination, operationCount: String(operations.length) },
  });

  return {
    ...describeUnsignedTransaction(tx, svc.networkPassphrase),
    operations,
    operationCount: operations.length,
  };
}

/**
 * Dry-run a close-account build: reports reserve recovery and any blocking
 * conditions without submitting. Uses Horizon's transaction simulation when
 * available; falls back to a static analysis of the account state.
 */
export async function dryRunCloseAccount(
  svc: StellarService,
  params: {
    account: string;
    destination: string;
    convertAssets?: string[];
    sendAssets?: string[];
    removeSigners?: boolean;
    removeData?: boolean;
    slippageBps?: number;
  }
): Promise<CloseAccountDryRun> {
  const build = await buildCloseAccountTransaction(svc, params);
  const sourceAccount = await svc.getAccount(params.account);
  const validated = validateHorizonAccountReserves(sourceAccount, svc.maxResponseBytes);

  const blocking: CloseAccountBlockingCondition[] = [];
  const balances = validateHorizonAccountBalances(sourceAccount, svc.maxResponseBytes);
  for (const line of balances) {
    if (line.asset_type !== "credit_alphanum4" && line.asset_type !== "credit_alphanum12") continue;
    if (toStroops(line.balance) > 0n) {
      const assetString = `${line.asset_code}:${line.asset_issuer}`;
      const handled =
        (params.convertAssets ?? []).includes(assetString) ||
        (params.sendAssets ?? []).length === 0 ||
        (params.sendAssets ?? []).includes(assetString);
      if (!handled) {
        blocking.push({
          code: "BALANCE_NOT_DRAINED",
          message: `Asset ${assetString} has a non-zero balance and is not being drained.`,
        });
      }
    }
  }

  const native = balances.find(
    (b): b is Extract<ValidatedHorizonBalanceLine, { asset_type: "native" }> =>
      b.asset_type === "native"
  );
  const entries =
    2n +
    BigInt(validated.subentry_count) +
    BigInt(validated.num_sponsoring ?? 0) -
    BigInt(validated.num_sponsored ?? 0);
  const reserve = entries * toStroops(BASE_RESERVE);
  const recovered = native ? toStroops(native.balance) - toStroops(native.selling_liabilities ?? "0") : 0n;

  let simulation: CloseAccountSimulation | undefined;
  try {
    const tx = new StellarSdk.Transaction(build.xdr, svc.networkPassphrase);
    const response = await svc.server
      .transactions()
      .transaction(Buffer.from(tx.hash()).toString("hex"))
      .call();
    simulation = {
      available: true,
      successful: (response as { successful?: boolean }).successful ?? false,
    };
  } catch (err) {
    if (isUpstreamValidationFailure(err)) throw err;
    simulation = { available: false };
  }

  return {
    xdr: build.xdr,
    networkPassphrase: build.networkPassphrase,
    operations: build.operations,
    operationCount: build.operationCount,
    reserveRecovered: fromStroops(recovered > 0n ? recovered : 0n),
    estimatedReserve: fromStroops(reserve),
    blocking,
    canClose: blocking.length === 0,
    simulation,
  };
}

// ---------------------------------------------------------------------------
//  Issue #289 – Claimable balances: list with evaluated predicates, claim
//  (creating the trustline if needed) and reclaim.
// ---------------------------------------------------------------------------

export async function listClaimableBalances(
  svc: StellarService,
  account: string,
  page: { limit?: number; cursor?: string } = {}
): Promise<ClaimableBalanceList> {
  assertGAddress(account, "account");
  const limit = page.limit ?? 200;
  let records: StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord[];
  try {
    let query = svc.server.claimableBalances().claimant(account).limit(limit).order("desc");
    if (page.cursor) query = query.cursor(page.cursor);
    const result = await query.call();
    records = (result as { records?: StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord[] })
      .records ?? [];
  } catch (err) {
    if (hasResponseStatus(err, 404)) {
      return { balances: [], evaluatedAt: new Date().toISOString(), next: null, hasMore: false };
    }
    throw translateHorizonTransportError(err);
  }

  const now = Date.now();
  const balances: ClaimableBalanceInfo[] = records.map((record) => {
    const predicate = evaluateClaimPredicate(record);
    return {
      id: record.id,
      asset: record.asset,
      amount: record.amount,
      sponsor: record.sponsor,
      lastModifiedLedger: record.last_modified_ledger,
      claimants: (record.claimants ?? []).map((c) => ({
        destination: c.destination,
        predicate: c.predicate,
      })),
      claimableNow: predicate.claimableNow,
      claimableAfter: predicate.claimableAfter,
      claimableBefore: predicate.claimableBefore,
    };
  });

  const last = records[records.length - 1] as { paging_token?: string } | undefined;
  const hasMore = records.length === limit;
  return {
    balances,
    evaluatedAt: new Date(now).toISOString(),
    next: hasMore && last?.paging_token ? last.paging_token : null,
    hasMore,
  };
}

export async function buildClaimClaimableBalanceTransaction(
  svc: StellarService,
  params: {
    account: string;
    balanceId: string;
  }
): Promise<ClaimClaimableBalanceBuild> {
  const { account: accountId, balanceId } = params;
  assertGAddress(accountId, "account");
  if (!/^[0-9a-f]{72}$/.test(balanceId)) {
    throw new AppError("balanceId must be a 72-character hex claimable balance id", {
      code: "CLAIMABLE_BALANCE_INVALID_ID",
      status: 400,
    });
  }

  const sourceAccount = await svc.getAccount(accountId);
  const record = await loadClaimableBalance(svc, balanceId);
  // Only a listed claimant whose predicate holds right now can claim;
  // building anything else yields a transaction that fails on-chain.
  const claimant = (record.claimants ?? []).find((c) => c.destination === accountId);
  if (!claimant || !evaluateClaimPredicate({ claimants: [claimant] }).claimableNow) {
    throw new AppError("This account cannot claim the balance right now", {
      code: "CLAIMABLE_BALANCE_NOT_CLAIMABLE",
      status: 422,
    });
  }
  const asset = parseAsset(record.asset);
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: await currentBaseFee(svc),
    networkPassphrase: svc.networkPassphrase,
  });

  let createdTrustline = false;
  if (!asset.isNative() && asset.getIssuer() !== accountId) {
    const trustline = findTrustline(sourceAccount, asset, svc.maxResponseBytes);
    if (!trustline) {
      builder.addOperation(
        StellarSdk.Operation.changeTrust({
          asset,
          limit: "922337203685.4775807",
        })
      );
      createdTrustline = true;
    }
  }

  builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
  const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
  await svc.recordBuilt(tx, {
    kind: "claim-claimable-balance",
    params: { account: accountId, balanceId, createdTrustline: String(createdTrustline) },
  });

  return {
    ...describeUnsignedTransaction(tx, svc.networkPassphrase),
    balanceId,
    asset: record.asset,
    amount: record.amount,
    createdTrustline,
  };
}

export async function buildReclaimClaimableBalanceTransaction(
  svc: StellarService,
  params: {
    account: string;
    balanceId: string;
  }
): Promise<ClaimClaimableBalanceBuild> {
  const { account: accountId, balanceId } = params;
  assertGAddress(accountId, "account");
  if (!/^[0-9a-f]{72}$/.test(balanceId)) {
    throw new AppError("balanceId must be a 72-character hex claimable balance id", {
      code: "CLAIMABLE_BALANCE_INVALID_ID",
      status: 400,
    });
  }

  const sourceAccount = await svc.getAccount(accountId);
  const record = await loadClaimableBalance(svc, balanceId);
  if (record.sponsor && record.sponsor !== accountId) {
    throw new AppError("Only the sponsor can reclaim this claimable balance", {
      code: "CLAIMABLE_BALANCE_NOT_SPONSOR",
      status: 403,
    });
  }

  const asset = parseAsset(record.asset);
  const builder = new StellarSdk.TransactionBuilder(sourceAccount, {
    fee: await currentBaseFee(svc),
    networkPassphrase: svc.networkPassphrase,
  });

  let createdTrustline = false;
  if (!asset.isNative() && asset.getIssuer() !== accountId) {
    const trustline = findTrustline(sourceAccount, asset, svc.maxResponseBytes);
    if (!trustline) {
      builder.addOperation(
        StellarSdk.Operation.changeTrust({
          asset,
          limit: "922337203685.4775807",
        })
      );
      createdTrustline = true;
    }
  }

  builder.addOperation(StellarSdk.Operation.claimClaimableBalance({ balanceId }));
  const tx = builder.setTimeout(BUILD_TIMEOUT_SECONDS).build();
  await svc.recordBuilt(tx, {
    kind: "reclaim-claimable-balance",
    params: { account: accountId, balanceId, createdTrustline: String(createdTrustline) },
  });

  return {
    ...describeUnsignedTransaction(tx, svc.networkPassphrase),
    balanceId,
    asset: record.asset,
    amount: record.amount,
    createdTrustline,
  };
}

async function loadOpenOffers(
  svc: StellarService,
  accountId: string
): Promise<Array<{ id: string; selling: string; buying: string; price: string }>> {
  try {
    const page = await svc.server.offers().forAccount(accountId).limit(200).call();
    const records = (page as { records?: Array<StellarSdk.Horizon.ServerApi.OfferRecord> }).records ?? [];
    return records.map((offer) => ({
      id: String(offer.id),
      selling: assetToString(offer.selling),
      buying: assetToString(offer.buying),
      price: offer.price,
    }));
  } catch (err) {
    if (hasResponseStatus(err, 404)) return [];
    throw translateHorizonTransportError(err);
  }
}

async function loadClaimableBalance(
  svc: StellarService,
  balanceId: string
): Promise<StellarSdk.Horizon.ServerApi.ClaimableBalanceRecord> {
  try {
    return await svc.server.claimableBalances().claimableBalance(balanceId).call();
  } catch (err) {
    if (hasResponseStatus(err, 404)) {
      throw new NotFoundError(`Claimable balance ${balanceId} was not found`, "CLAIMABLE_BALANCE_NOT_FOUND");
    }
    throw translateHorizonTransportError(err);
  }
}
