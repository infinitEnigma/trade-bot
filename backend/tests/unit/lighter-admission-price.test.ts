/** @format */

type AdmissionPriceModule =
  typeof import("../../src/infrastructure/external/lighter/admission-price");

describe("Lighter admission mark-price reader", () => {
  let admissionPrice: AdmissionPriceModule;
  let venueGet: jest.Mock;
  let resolveMarketId: jest.Mock;
  let debug: jest.Mock;

  beforeEach(() => {
    jest.resetModules();
    venueGet = jest.fn().mockResolvedValue({
      data: {
        code: 200,
        order_book_details: [
          { market_id: 4095, symbol: "ETH", mark_price: "2349.37" },
        ],
      },
    });
    resolveMarketId = jest.fn().mockResolvedValue(4095);
    debug = jest.fn();

    jest.doMock(
      "../../src/infrastructure/external/lighter/venue-client",
      () => ({
        venueClient: jest.fn(() => ({ get: venueGet })),
      })
    );
    jest.doMock(
      "../../src/infrastructure/external/lighter/market-directory",
      () => ({ resolveMarketId })
    );
    jest.doMock("../../src/core/logging/context-aware-logger.service", () => ({
      integrationLogger: {
        debug,
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      },
    }));

    admissionPrice = require("../../src/infrastructure/external/lighter/admission-price");
  });

  it("reads the same uncached mark price endpoint used by the engine", async () => {
    const beforeRead = Date.now();
    const quote = await admissionPrice.readLighterAdmissionPrice({
      venue: "lighter",
      environment: "testnet",
      symbol: "ETH",
    });

    expect(resolveMarketId).toHaveBeenCalledWith("ETH", "testnet");
    expect(venueGet).toHaveBeenCalledWith("/api/v1/orderBookDetails", {
      params: { market_id: 4095 },
    });
    expect(quote).toMatchObject({
      venue: "lighter",
      environment: "testnet",
      resolvedInstrument: "4095",
      price: 2349.37,
      sourceTimestampMs: null,
    });
    expect(quote.readAtMs).toBeGreaterThanOrEqual(beforeRead);
    expect(debug).toHaveBeenCalledWith(
      "Lighter admission mark price read",
      expect.objectContaining({ symbol: "ETH", price: 2349.37 })
    );
  });

  it("fails closed when the market is not listed", async () => {
    resolveMarketId.mockResolvedValueOnce(null);

    await expect(
      admissionPrice.readLighterAdmissionPrice({
        venue: "lighter",
        environment: "testnet",
        symbol: "UNKNOWN",
      })
    ).rejects.toThrow(/not listed/);
    expect(venueGet).not.toHaveBeenCalled();
  });

  it("fails closed if the venue returns details for another market", async () => {
    venueGet.mockResolvedValueOnce({
      data: {
        code: 200,
        order_book_details: [
          { market_id: 4096, symbol: "BTC", mark_price: "65000" },
        ],
      },
    });

    await expect(
      admissionPrice.readLighterAdmissionPrice({
        venue: "lighter",
        environment: "testnet",
        symbol: "ETH",
      })
    ).rejects.toThrow(/no matching market details/);
  });

  it.each(["0", "-1", "not-a-price", undefined])(
    "fails closed for an invalid mark price (%s)",
    async markPrice => {
      venueGet.mockResolvedValueOnce({
        data: {
          code: 200,
          order_book_details: [
            { market_id: 4095, symbol: "ETH", mark_price: markPrice },
          ],
        },
      });

      await expect(
        admissionPrice.readLighterAdmissionPrice({
          venue: "lighter",
          environment: "testnet",
          symbol: "ETH",
        })
      ).rejects.toThrow(/no usable mark price/);
    }
  );

  it("surfaces venue rejections instead of falling back to a candle price", async () => {
    venueGet.mockResolvedValueOnce({
      data: { code: 503, message: "temporarily unavailable" },
    });

    await expect(
      admissionPrice.readLighterAdmissionPrice({
        venue: "lighter",
        environment: "testnet",
        symbol: "ETH",
      })
    ).rejects.toThrow(/order book details error: temporarily unavailable/);
  });
});
