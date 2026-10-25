import {
  createGridAdmissionService,
  type GridAdmissionFactoryOptions,
} from "../../src/infrastructure/external/admission/grid-admission.factory";
import type {
  AdmissionPriceRequest,
  IMarketPriceReader,
} from "../../src/core/strategies/admission/market-price-reader.port";

const POLICY_ENV = {
  MAX_ORDER_NOTIONAL_BY_SYMBOL: "BTC=5000",
};

const request = {
  botId: "bot-1",
  runId: "run-1",
  preparationVersion: 1,
  config: { gridSize: 10, gridRangePercent: 5, orderQuantity: 1 },
  symbol: "BTC",
  venue: "lighter" as const,
  environment: "testnet" as const,
};

const estimate = {
  botId: "bot-1",
  runId: "run-1",
  preparationVersion: 1,
  symbol: "BTC",
  gridSize: 10,
  orderQuantity: 1,
  priceUsed: 100,
  estimatedRestingNotional: 607.5,
  perOrderNotional: 102.5,
};

function readersFor(
  calls: AdmissionPriceRequest[]
): GridAdmissionFactoryOptions["venueReaders"] {
  const reader: IMarketPriceReader = {
    async readPrice(priceRequest) {
      calls.push(priceRequest);
      return {
        venue: priceRequest.venue,
        environment: priceRequest.environment,
        resolvedInstrument: "market-1",
        price: 100,
        sourceTimestampMs: Date.now(),
        readAtMs: Date.now(),
      };
    },
  };
  return { kodiak: reader, lighter: reader };
}

describe("createGridAdmissionService", () => {
  it("wires venue-scoped pricing and the configured order cap", async () => {
    const calls: AdmissionPriceRequest[] = [];
    const service = createGridAdmissionService({
      env: POLICY_ENV,
      venueReaders: readersFor(calls),
    });

    const result = await service.admit(request, estimate);

    expect(calls).toEqual([
      { venue: "lighter", environment: "testnet", symbol: "BTC" },
    ]);
    expect(result.authorizedNotional).toBeCloseTo(607.5, 6);
  });

  it("keeps an unset per-order limit fail-closed", async () => {
    const calls: AdmissionPriceRequest[] = [];
    const service = createGridAdmissionService({
      env: {},
      venueReaders: readersFor(calls),
    });

    await expect(service.admit(request, estimate)).rejects.toMatchObject({
      reason: "POLICY_NOT_CONFIGURED",
    });
    expect(calls).toHaveLength(1);
  });

  it("surfaces malformed admission policy at construction time", () => {
    expect(() =>
      createGridAdmissionService({
        env: { MAX_ORDER_NOTIONAL_BY_SYMBOL: "BTC=invalid" },
        venueReaders: readersFor([]),
      })
    ).toThrow(/positive finite number/);
  });
});
