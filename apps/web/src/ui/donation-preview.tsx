import { useEffect, useRef, useState } from "react";

type DonationPreviewProps = {
  providerEnabled: boolean;
  onContinue: () => void;
};

/** An optional, local preview. The host decides how to return to recipes. */
export function DonationPreview({ providerEnabled, onContinue }: DonationPreviewProps) {
  return (
    <section aria-label="Donation preview">
      <h2>Support Honest Onions</h2>
      <p>Donations are optional. Every recipe feature is free.</p>
      <p>This preview uses a simulated provider. No money changes hands.</p>
      <button type="button" onClick={onContinue}>
        Continue without donating
      </button>
      {providerEnabled ? (
        <SimulatedProvider />
      ) : (
        <>
          <p role="status">The simulated provider is unavailable.</p>
          <button type="button" disabled>
            Preview donation
          </button>
        </>
      )}
    </section>
  );
}

const messages = {
  ready: "",
  pending: "Choose how to leave the simulated provider.",
  cancelled: "Donation preview cancelled.",
  failed: "The simulated provider failed. You can try again or continue without donating.",
  returned: "You returned from the simulated provider. No payment has been confirmed.",
};

// Disabling the provider unmounts this simulation and discards any pending handoff.
function SimulatedProvider() {
  const [phase, setPhase] = useState<keyof typeof messages>("ready");
  const status = useRef<HTMLParagraphElement>(null);
  const pending = phase === "pending";

  useEffect(() => {
    if (phase !== "ready") status.current?.focus();
  }, [phase]);

  return (
    <>
      <p role="status" tabIndex={-1} ref={status}>
        {messages[phase]}
      </p>
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          setPhase("pending");
        }}
      >
        Preview donation
      </button>
      {pending && (
        <fieldset>
          <legend>Simulated provider</legend>
          <button
            type="button"
            onClick={() => {
              setPhase("cancelled");
            }}
          >
            Cancel
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setPhase("failed");
            }}
          >
            Simulate failure
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setPhase("returned");
            }}
          >
            Return to Honest Onions
          </button>
        </fieldset>
      )}
    </>
  );
}
