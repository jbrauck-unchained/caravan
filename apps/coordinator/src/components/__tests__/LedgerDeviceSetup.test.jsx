import React from "react";
import { act, fireEvent, render, screen } from "../../utils/test-utils";

import LedgerDeviceSetup from "../Wallet/LedgerDeviceSetup";

const { setup } = vi.hoisted(() => ({
  setup: { instances: [], run: null },
}));

vi.mock("@caravan/wallets", () => {
  class LedgerSetupDevice {
    constructor(args) {
      this.args = args;
      setup.instances.push(this);
    }

    run() {
      return setup.run(this);
    }
  }
  return {
    LEDGER_ERROR_TAGS: { NOT_GENUINE: "LedgerNotGenuine" },
    LEDGER_SETUP_STEPS: {
      GENUINE_CHECK: "genuine-check",
      INSTALL_APP: "install-app",
      DEVICE_INFO: "device-info",
    },
    LedgerSetupDevice,
  };
});

const DEVICE = {
  model: "Ledger Nano S Plus",
  firmwareVersion: "1.4.0",
  firmwareUpdate: null,
  apps: [{ name: "Bitcoin Test", version: "2.4.1", update: null }],
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("LedgerDeviceSetup", () => {
  beforeEach(() => {
    setup.instances = [];
    setup.run = null;
  });

  const renderSetup = (props = {}) => {
    const onStart = vi.fn();
    const onFinish = vi.fn();
    render(
      <LedgerDeviceSetup
        network="testnet"
        onStart={onStart}
        onFinish={onFinish}
        {...props}
      />,
    );
    return { onStart, onFinish, button: screen.getByRole("button") };
  };

  test("starts idle with a setup button", () => {
    const { button } = renderSetup();
    expect(button).toHaveTextContent("Check & set up Ledger");
    expect(button).toBeEnabled();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  test("is disabled while another Ledger request runs", () => {
    const { button } = renderSetup({ disabled: true });
    expect(button).toBeDisabled();
  });

  test("shows each step, device prompts and install progress, then the result", async () => {
    const pending = deferred();
    setup.run = () => pending.promise;
    const { button, onStart, onFinish } = renderSetup();

    fireEvent.click(button);
    expect(onStart).toHaveBeenCalled();
    expect(button).toBeDisabled();
    const interaction = setup.instances[0];
    expect(interaction.args.network).toEqual("testnet");

    act(() => interaction.args.onStep("genuine-check"));
    expect(screen.getByText(/genuine\.\.\./)).toBeInTheDocument();
    act(() => interaction.onDeviceInteraction("allow-secure-connection"));
    expect(screen.getByText(/allow the secure connection/)).toBeInTheDocument();

    act(() => interaction.args.onStep("install-app"));
    act(() =>
      interaction.args.onProgress({
        appName: "Bitcoin Test",
        appIndex: 0,
        appCount: 1,
        progress: 0.42,
      }),
    );
    expect(
      screen.getByText("Installing Bitcoin Test: 42%"),
    ).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "42",
    );
    expect(
      screen.queryByText(/allow the secure connection/),
    ).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve({
        isGenuine: true,
        installed: [{ name: "Bitcoin Test", version: "2.4.1" }],
        alreadyInstalled: [],
        device: DEVICE,
        firmwareUpdate: null,
      });
    });

    expect(screen.getByText("Your Ledger is ready")).toBeInTheDocument();
    expect(
      screen.getByText("Genuine Ledger (Ledger Nano S Plus)."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Bitcoin Test 2.4.1 installed."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Firmware 1.4.0 is up to date."),
    ).toBeInTheDocument();
    expect(onFinish).toHaveBeenCalled();
    expect(button).toBeEnabled();
  });

  test("tells the user to update firmware in Ledger Wallet", async () => {
    setup.run = async () => ({
      isGenuine: true,
      installed: [],
      alreadyInstalled: ["Bitcoin Test"],
      device: { ...DEVICE, firmwareUpdate: "1.5.0" },
      firmwareUpdate: "1.5.0",
    });
    const { button } = renderSetup();
    fireEvent.click(button);
    expect(
      await screen.findByText("Bitcoin Test 2.4.1 is already up to date."),
    ).toBeInTheDocument();
    expect(screen.getByText(/Firmware 1.5.0 is available/)).toHaveTextContent(
      "Update it with Ledger Wallet.",
    );
    expect(screen.queryByText(/is up to date/)).not.toBeInTheDocument();
  });

  test("shows errors and lets the user try again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setup.run = async () => {
      throw Object.assign(new Error("Couldn't reach Ledger's servers."), {
        tag: "FetchError",
      });
    };
    const { button, onFinish } = renderSetup();
    fireEvent.click(button);
    expect(
      await screen.findByText("Couldn't reach Ledger's servers."),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Do not use this device"),
    ).not.toBeInTheDocument();
    expect(onFinish).toHaveBeenCalled();
    expect(button).toBeEnabled();
  });

  test("warns prominently about a device that isn't genuine", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setup.run = async () => {
      throw Object.assign(new Error("This Ledger failed the genuine check."), {
        tag: "LedgerNotGenuine",
      });
    };
    const { button } = renderSetup();
    fireEvent.click(button);
    expect(
      await screen.findByText("Do not use this device"),
    ).toBeInTheDocument();
    expect(screen.getByText(/failed the genuine check/)).toBeInTheDocument();
  });
});
