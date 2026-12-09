import React, { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
  LEDGER_ERROR_TAGS,
  LEDGER_SETUP_STEPS,
  LedgerSetupDevice,
} from "@caravan/wallets";
import {
  Alert,
  AlertTitle,
  Box,
  Button,
  LinearProgress,
  Typography,
} from "@mui/material";

const STEP_TEXT = {
  [LEDGER_SETUP_STEPS.GENUINE_CHECK]: "Checking that your Ledger is genuine...",
  [LEDGER_SETUP_STEPS.INSTALL_APP]: "Installing or updating the Bitcoin app...",
  [LEDGER_SETUP_STEPS.DEVICE_INFO]:
    "Reading your Ledger's firmware and apps...",
};

const PROMPT_TEXT = {
  "unlock-device": "Unlock your Ledger.",
  "allow-secure-connection":
    "On your Ledger, allow the secure connection to Ledger.",
};

function appSummary(result) {
  const installed = result.installed.map(
    ({ name, version }) => `${name} ${version} installed.`,
  );
  const upToDate = result.alreadyInstalled.map((name) => {
    const app = result.device.apps.find((a) => a.name === name);
    return app
      ? `${name} ${app.version} is already up to date.`
      : `${name} is already up to date.`;
  });
  return [...installed, ...upToDate];
}

/**
 * Checks that a Ledger is genuine and installs or updates the Bitcoin app
 * for `network`, so users don't have to leave Caravan for Ledger Wallet.
 */
const LedgerDeviceSetup = ({ network, disabled, onStart, onFinish }) => {
  const [status, setStatus] = useState("idle");
  const [step, setStep] = useState(null);
  const [prompt, setPrompt] = useState(null);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const mounted = useRef(true);

  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const ifMounted =
    (fn) =>
    (...args) => {
      if (mounted.current) fn(...args);
    };

  const run = async () => {
    setStatus("running");
    setStep(null);
    setPrompt(null);
    setProgress(null);
    setResult(null);
    setError(null);
    onStart();

    const interaction = new LedgerSetupDevice({
      network,
      onStep: ifMounted((nextStep) => {
        setStep(nextStep);
        setPrompt(null);
      }),
      onProgress: ifMounted((nextProgress) => {
        setProgress(nextProgress);
        setPrompt(null);
      }),
    });
    interaction.onDeviceInteraction = ifMounted((required) => {
      setPrompt(PROMPT_TEXT[required] || "Check your Ledger.");
    });

    try {
      const setupResult = await interaction.run();
      if (mounted.current) {
        setResult(setupResult);
        setStatus("done");
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
      if (mounted.current) {
        setError(e);
        setStatus("error");
      }
    }
    onFinish();
  };

  const running = status === "running";

  return (
    <Box mt={2} mb={1}>
      <Typography variant="body2" color="textSecondary">
        New Ledger, or not sure it&rsquo;s ready? Check that it&rsquo;s genuine
        and install or update the Bitcoin app here. This uses Ledger&rsquo;s
        servers.
      </Typography>
      <Box mt={1}>
        <Button
          type="button"
          variant="outlined"
          onClick={run}
          disabled={disabled || running}
        >
          Check &amp; set up Ledger
        </Button>
      </Box>

      {running && (
        <Box mt={2}>
          <Typography variant="body2">
            {STEP_TEXT[step] || "Connecting to your Ledger..."}
          </Typography>
          {prompt && (
            <Typography variant="body2" fontWeight="bold">
              {prompt}
            </Typography>
          )}
          {step === LEDGER_SETUP_STEPS.INSTALL_APP && progress ? (
            <Box mt={1}>
              <LinearProgress
                variant="determinate"
                value={Math.round(progress.progress * 100)}
              />
              <Typography variant="caption">
                {`Installing ${progress.appName}: ${Math.round(
                  progress.progress * 100,
                )}%`}
              </Typography>
            </Box>
          ) : (
            <LinearProgress sx={{ mt: 1 }} />
          )}
        </Box>
      )}

      {status === "done" && result && (
        <Box mt={2}>
          <Alert severity="success">
            <AlertTitle>Your Ledger is ready</AlertTitle>
            <div>Genuine Ledger ({result.device.model}).</div>
            {appSummary(result).map((line) => (
              <div key={line}>{line}</div>
            ))}
            {!result.firmwareUpdate && (
              <div>Firmware {result.device.firmwareVersion} is up to date.</div>
            )}
          </Alert>
          {result.firmwareUpdate && (
            <Alert severity="warning" sx={{ mt: 1 }}>
              Firmware {result.firmwareUpdate} is available (this Ledger has{" "}
              {result.device.firmwareVersion}). Update it with Ledger Wallet.
            </Alert>
          )}
        </Box>
      )}

      {status === "error" && error && (
        <Box mt={2}>
          {error.tag === LEDGER_ERROR_TAGS.NOT_GENUINE ? (
            <Alert severity="error">
              <AlertTitle>Do not use this device</AlertTitle>
              {error.message}
            </Alert>
          ) : (
            <Alert severity="error">{error.message}</Alert>
          )}
        </Box>
      )}
    </Box>
  );
};

LedgerDeviceSetup.propTypes = {
  network: PropTypes.string.isRequired,
  disabled: PropTypes.bool,
  onStart: PropTypes.func,
  onFinish: PropTypes.func,
};

LedgerDeviceSetup.defaultProps = {
  disabled: false,
  onStart: () => {},
  onFinish: () => {},
};

export default LedgerDeviceSetup;
