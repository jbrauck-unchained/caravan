import { describe, it, expect } from "vitest";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";

import TransactionFlowDiagram from "./TransactionFlowDiagram";
import { TransactionFlow } from "./model";

const spend: TransactionFlow = {
  inputs: [
    {
      id: "in-0",
      role: "wallet",
      address: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
      outpoint: "aa:0",
      valueSats: 100_000,
    },
  ],
  outputs: [
    {
      id: "out-0",
      role: "external",
      address: "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
      valueSats: 70_000,
    },
    {
      id: "out-1",
      role: "change",
      address: "bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l",
      valueSats: 29_000,
    },
  ],
  feeSats: 1_000,
};

describe("TransactionFlowDiagram", () => {
  it("labels each side from the wallet's point of view", () => {
    render(<TransactionFlowDiagram flow={spend} feeRate="5" />);
    expect(screen.getByText("1 input → 2 outputs")).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: /1 inputs to 2 outputs/ }),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("This wallet: 0.00100000 BTC"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("Recipient: 0.00070000 BTC"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Change: 0.00029000 BTC")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Network fee: 0.00001000 BTC"),
    ).toBeInTheDocument();
  });

  it("summarizes the spend", () => {
    render(<TransactionFlowDiagram flow={spend} feeRate="5" />);
    expect(screen.getByText("Sent to recipients")).toBeInTheDocument();
    expect(screen.getByText("Back to this wallet")).toBeInTheDocument();
    expect(screen.getAllByText("5 sat/vB").length).toBeGreaterThan(0);
  });

  it("uses receiving language when the wallet didn't fund the transaction", () => {
    render(
      <TransactionFlowDiagram
        flow={{
          inputs: [{ ...spend.inputs[0], role: "external" }],
          outputs: [
            { ...spend.outputs[0], role: "wallet" },
            { ...spend.outputs[1], role: "external" },
          ],
          feeSats: 1_000,
        }}
      />,
    );
    expect(screen.getByLabelText("Received: 0.00070000 BTC")).toBeVisible();
    expect(screen.getByText("To others")).toBeInTheDocument();
  });

  it("folds extra inputs and expands them on request", () => {
    const many: TransactionFlow = {
      ...spend,
      inputs: Array.from({ length: 9 }, (_, i) => ({
        id: `in-${i}`,
        role: "wallet" as const,
        outpoint: `aa:${i}`,
        valueSats: 11_111,
      })),
      outputs: [{ ...spend.outputs[0], valueSats: 98_999 }],
    };
    render(<TransactionFlowDiagram flow={many} maxVisible={4} />);

    const more = screen.getByRole("button", { name: /\+6 more inputs/ });
    fireEvent.click(more);

    expect(
      screen.queryByRole("button", { name: /more inputs/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("flow-node-in-8")).toBeInTheDocument();
  });

  it("explains when input values had to be estimated", () => {
    render(
      <TransactionFlowDiagram
        flow={{
          ...spend,
          inputs: [{ ...spend.inputs[0], role: "unknown", valueSats: null }],
        }}
      />,
    );
    expect(
      screen.getByText(/1 input's value couldn't be looked up/),
    ).toBeInTheDocument();
  });
});
