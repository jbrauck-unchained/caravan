import { describe, it, expect } from "vitest";
import { DIMENSIONS, layoutFlow } from "./layout";
import { FlowEntry, TransactionFlow } from "./model";

const entry = (
  id: string,
  role: FlowEntry["role"],
  valueSats: number | null,
): FlowEntry => ({ id, role, valueSats });

const simpleSpend: TransactionFlow = {
  inputs: [entry("in-0", "wallet", 100_000)],
  outputs: [
    entry("out-0", "external", 70_000),
    entry("out-1", "change", 29_000),
  ],
  feeSats: 1_000,
};

const sideHeight = (flow: TransactionFlow, side: "input" | "output") =>
  layoutFlow(flow)
    .nodes.filter((n) => n.side === side)
    .reduce((s, n) => s + n.height, 0);

describe("layoutFlow", () => {
  it("draws the fee as the last output", () => {
    const { nodes } = layoutFlow(simpleSpend);
    expect(nodes.map((n) => [n.side, n.id])).toEqual([
      ["input", "in-0"],
      ["output", "out-0"],
      ["output", "out-1"],
      ["output", "fee"],
    ]);
  });

  it("gives both sides the central bar's height so bands meet it exactly", () => {
    const { center } = layoutFlow(simpleSpend);
    expect(sideHeight(simpleSpend, "input")).toBeCloseTo(center.height, 1);
    expect(sideHeight(simpleSpend, "output")).toBeCloseTo(center.height, 1);
  });

  it("orders band thickness by value and keeps small values visible", () => {
    const { nodes } = layoutFlow(simpleSpend);
    const [payment, change, fee] = nodes.filter((n) => n.side === "output");
    expect(payment.height).toBeGreaterThan(change.height);
    expect(change.height).toBeGreaterThan(fee.height);
    expect(fee.height).toBeGreaterThanOrEqual(DIMENSIONS.minBand);
  });

  it("keeps every node inside the drawing", () => {
    const layout = layoutFlow(simpleSpend);
    layout.nodes.forEach((node) => {
      expect(node.y).toBeGreaterThanOrEqual(0);
      expect(node.y + node.height).toBeLessThanOrEqual(layout.height + 0.01);
    });
  });

  describe("with many entries", () => {
    const consolidation: TransactionFlow = {
      inputs: Array.from({ length: 10 }, (_, i) =>
        entry(`in-${i}`, "wallet", 10_000),
      ),
      outputs: Array.from({ length: 8 }, (_, i) =>
        entry(`out-${i}`, i < 7 ? "external" : "wallet", 12_000),
      ),
      feeSats: 4_000,
    };

    it("folds the tail into a '+N more' node", () => {
      const inputs = layoutFlow(consolidation, { maxVisible: 4 }).nodes.filter(
        (n) => n.side === "input",
      );
      expect(inputs).toHaveLength(4);
      expect(inputs[3]).toMatchObject({
        id: "input-more",
        hiddenCount: 7,
        valueSats: 70_000,
        role: "wallet",
      });
    });

    it("never folds payments back to the wallet, or the fee", () => {
      const outputs = layoutFlow(consolidation, {
        maxVisible: 4,
      }).nodes.filter((n) => n.side === "output");
      expect(outputs.map((n) => n.id)).toEqual([
        "out-0",
        "out-1",
        "output-more",
        "out-7",
        "fee",
      ]);
      expect(outputs[2]).toMatchObject({ role: "external", hiddenCount: 5 });
    });

    it("marks a folded group of mixed roles as unknown", () => {
      const mixed: TransactionFlow = {
        ...consolidation,
        inputs: consolidation.inputs.map((input, i) =>
          i % 2 ? { ...input, role: "external" as const } : input,
        ),
      };
      const inputs = layoutFlow(mixed, { maxVisible: 4 }).nodes.filter(
        (n) => n.side === "input",
      );
      expect(inputs[3]).toMatchObject({ id: "input-more", role: "unknown" });
    });

    it("shows everything once expanded", () => {
      const { nodes } = layoutFlow(consolidation, {
        maxVisible: 4,
        expandInputs: true,
        expandOutputs: true,
      });
      expect(nodes.filter((n) => n.side === "input")).toHaveLength(10);
      expect(nodes.filter((n) => n.side === "output")).toHaveLength(9);
    });
  });

  it("sizes unknown inputs from the value left unaccounted for", () => {
    const flow: TransactionFlow = {
      inputs: [entry("in-0", "wallet", 25_000), entry("in-1", "unknown", null)],
      outputs: [entry("out-0", "external", 99_000)],
      feeSats: 1_000,
    };
    const [known, unknown] = layoutFlow(flow).nodes.filter(
      (n) => n.side === "input",
    );
    // The unknown input stands in for the missing 75,000 sats.
    expect(unknown.height).toBeGreaterThan(known.height * 2);
    expect(unknown.valueSats).toBeNull();
  });

  it("produces a closed band path for every node", () => {
    layoutFlow(simpleSpend).nodes.forEach((node) => {
      expect(node.bandPath).toMatch(/^M[\d.,-]+ C.* L.* C.* Z$/);
    });
  });
});
