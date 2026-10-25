/** @format */

/**
 * Lighter admission-price reader — uses the same uncached mark-price endpoint
 * as the engine's `getTicker`. Candle closes are intentionally not used:
 * Lighter's testnet candle feed can lag its mark price substantially.
 *
 * The market id is resolved from Lighter's public market catalog. The mark
 * endpoint does not publish a quote timestamp, so freshness is bounded by the
 * uncached request's completion time and the venue client's network timeout.
 * The admission service applies its configured age budget from that read time.
 */

import { isAxiosError } from "axios";
import { lighterBaseUrl } from "../exchange-accounts/lighter-verifier";
import { venueClient } from "./venue-client";
import { resolveMarketId } from "./market-directory";
import { integrationLogger as logger } from "../../../core/logging/context-aware-logger.service";
import type {
  AdmissionEnvironment,
  AdmissionMarketPrice,
  AdmissionPriceRequest,
  IMarketPriceReader,
} from "../../../core/strategies/admission/market-price-reader.port";

interface LighterOrderBookDetail {
  market_id?: unknown;
  symbol?: unknown;
  mark_price?: unknown;
}

const toNumber = (value: unknown): number => {
  const parsed = typeof value === "string" ? parseFloat(value) : Number(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
};

/**
 * Read Lighter's mark price for one instrument.
 *
 * THROWS when the price cannot be established — the caller treats a throw as
 * "no admission" and never falls back to the engine's reported price.
 */
export async function readLighterAdmissionPrice(
  request: AdmissionPriceRequest
): Promise<AdmissionMarketPrice> {
  const { symbol, environment } = request;

  const marketId = await resolveMarketId(symbol, environment);
  if (marketId === null) {
    throw new Error(
      `Lighter symbol "${symbol}" is not listed on ${environment} — cannot price the admission`
    );
  }

  let detail: LighterOrderBookDetail | undefined;
  try {
    const response = await venueClient(lighterBaseUrl(environment)).get(
      "/api/v1/orderBookDetails",
      { params: { market_id: marketId } }
    );
    const body = response.data as
      | {
          code?: unknown;
          message?: unknown;
          order_book_details?: unknown;
        }
      | undefined;
    if (body?.code !== undefined && Number(body.code) !== 200) {
      const reason =
        typeof body.message === "string"
          ? body.message
          : `code ${String(body.code)}`;
      throw new Error(`Lighter order book details error: ${reason}`);
    }
    const rows = Array.isArray(body?.order_book_details)
      ? (body.order_book_details as LighterOrderBookDetail[])
      : [];
    detail = rows.find(row => Number(row?.market_id) === marketId);
  } catch (error) {
    const detailMessage = isAxiosError(error)
      ? (error.response?.data as { message?: unknown } | undefined)?.message
      : error instanceof Error
        ? error.message
        : String(error);
    throw new Error(
      `Lighter mark-price read failed for "${symbol}" on ${environment}: ${String(detailMessage)}`
    );
  }

  if (
    !detail ||
    typeof detail.symbol !== "string" ||
    detail.symbol.trim().toUpperCase() !== symbol.trim().toUpperCase()
  ) {
    throw new Error(
      `Lighter returned no matching market details for "${symbol}" (market ${marketId}) on ${environment}`
    );
  }

  const markPrice = toNumber(detail.mark_price);
  if (!Number.isFinite(markPrice) || markPrice <= 0) {
    throw new Error(
      `Lighter returned no usable mark price for "${symbol}" on ${environment} — cannot price the admission`
    );
  }

  const readAtMs = Date.now();
  logger.debug("Lighter admission mark price read", {
    symbol,
    environment,
    marketId,
    price: markPrice,
    readAtMs,
  });

  return {
    venue: "lighter",
    environment: environment as AdmissionEnvironment,
    resolvedInstrument: String(marketId),
    price: markPrice,
    sourceTimestampMs: null,
    readAtMs,
  };
}

/** The Lighter reader bound to the core port. */
export const lighterAdmissionPriceReader: IMarketPriceReader = {
  readPrice: readLighterAdmissionPrice,
};
