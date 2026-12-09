import { describe, it, expect, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import type { BlockchainClient } from "@caravan/clients";

import { fetchTransactionFlowSource, transactionKeys } from "./transactions";

const tx = (vin: Array<[string, number]>, vout: Array<[string, string]>) => ({
  txid: "",
  version: 2,
  locktime: 0,
  size: 0,
  weight: 0,
  fee: 0,
  status: { confirmed: true },
  vin: vin.map(([txid, index]) => ({ txid, vout: index, sequence: 0 })),
  vout: vout.map(([address, value]) => ({
    value,
    scriptPubkey: "",
    scriptPubkeyAddress: address,
  })),
});

const transactions: Record<string, ReturnType<typeof tx>> = {
  spend: tx(
    [
      ["funding", 0],
      ["funding", 1],
      ["missing", 0],
    ],
    [["bc1qpayee", "0.5"]],
  ),
  funding: tx(
    [],
    [
      ["bc1qa", "0.3"],
      ["bc1qb", "0.20000001"],
    ],
  ),
};

// Failed lookups are expected here; keep react-query from logging them.
const quietLogger = { log: () => {}, warn: () => {}, error: () => {} };
const newQueryClient = () =>
  new QueryClient({
    logger: quietLogger,
    defaultOptions: { queries: { retry: false } },
  });

const makeClient = () => {
  const getTransaction = vi.fn(async (txid: string) => {
    if (!transactions[txid]) throw new Error("not found");
    return transactions[txid];
  });
  return {
    client: { getTransaction } as unknown as BlockchainClient,
    getTransaction,
  };
};

describe("fetchTransactionFlowSource", () => {
  it("resolves each input's previous output, in input order", async () => {
    const { client } = makeClient();
    const { transaction, prevouts } = await fetchTransactionFlowSource(
      "spend",
      client,
      newQueryClient(),
    );

    expect(transaction).toBe(transactions.spend);
    expect(prevouts).toEqual([
      { valueSats: 30_000_000, address: "bc1qa" },
      { valueSats: 20_000_001, address: "bc1qb" },
      null,
    ]);
  });

  it("fetches a shared previous transaction once and caches it", async () => {
    const { client, getTransaction } = makeClient();
    const queryClient = newQueryClient();
    await fetchTransactionFlowSource("spend", client, queryClient);

    const calls = getTransaction.mock.calls.map(([txid]) => txid);
    expect(calls.filter((txid) => txid === "funding")).toHaveLength(1);
    expect(queryClient.getQueryData(transactionKeys.tx("funding"))).toBe(
      transactions.funding,
    );
  });

  it("fails when the transaction itself can't be fetched", async () => {
    const { client } = makeClient();
    const queryClient = newQueryClient();
    await expect(
      fetchTransactionFlowSource("missing", client, queryClient),
    ).rejects.toThrow("not found");
  });
});
