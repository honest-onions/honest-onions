// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DonationPreview } from "../src/ui/donation-preview.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const preview = () => button("Preview donation");
const continueFree = () => button("Continue without donating");
const provider = () => screen.queryByRole("group", { name: "Simulated provider" });

function setup(providerEnabled = true) {
  const onContinue = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const view = render(<DonationPreview providerEnabled={providerEnabled} onContinue={onContinue} />);
  return { user: userEvent.setup(), onContinue, fetch, rerender: view.rerender };
}

describe("optional donation preview", () => {
  test("the first keyboard action continues for free without opening the provider", async () => {
    const { user, onContinue, fetch } = setup();
    expect(screen.getByText(/Every recipe feature is free/)).toBeTruthy();
    await user.tab();
    expect(document.activeElement).toBe(continueFree());
    await user.keyboard("{Enter}");
    expect(onContinue).toHaveBeenCalledOnce();
    expect(provider()).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("only one handoff can be open, and recipes remain available during it", async () => {
    const { user, onContinue, fetch } = setup();
    await user.dblClick(preview());
    expect(preview().disabled).toBe(true);
    expect(provider()).not.toBeNull();
    await user.click(continueFree());
    expect(onContinue).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([
    ["Cancel", "Donation preview cancelled."],
    ["Simulate failure", "The simulated provider failed."],
    ["Return to Honest Onions", "No payment has been confirmed."],
  ])("%s leaves the free path and a fresh attempt available", async (action, message) => {
    const { user, onContinue, fetch } = setup();
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(preview());
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getByRole("status"));
    for (const name of ["Cancel", "Simulate failure", "Return to Honest Onions"]) {
      await user.tab();
      expect(document.activeElement).toBe(button(name));
      if (name === action) break;
    }
    await user.keyboard(" ");
    expect(provider()).toBeNull();
    expect(screen.getByRole("status").textContent).toContain(message);
    expect(document.activeElement).toBe(screen.getByRole("status"));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(continueFree());
    await user.keyboard("{Enter}");
    expect(onContinue).toHaveBeenCalledOnce();
    await user.click(preview());
    expect(provider()).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("disabling the provider discards an open attempt and leaves only the free action", async () => {
    const { user, onContinue, rerender, fetch } = setup();
    await user.click(preview());
    rerender(<DonationPreview providerEnabled={false} onContinue={onContinue} />);
    expect(screen.getByRole("status").textContent).toContain("unavailable");
    expect(preview().disabled).toBe(true);
    await user.click(preview());
    expect(provider()).toBeNull();
    await user.tab();
    expect(document.activeElement).toBe(continueFree());
    await user.keyboard("{Enter}");
    expect(onContinue).toHaveBeenCalledOnce();
    await user.tab();
    expect(document.activeElement).toBe(document.body);
    rerender(<DonationPreview providerEnabled onContinue={onContinue} />);
    expect(provider()).toBeNull();
    expect(preview().disabled).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a success flag in the URL cannot establish a payment", () => {
    const original = window.location.href;
    try {
      window.history.replaceState(null, "", "?success=true#paid");
      const { fetch } = setup();
      expect(screen.getByRole("status").textContent).toBe("");
      expect(provider()).toBeNull();
      expect(continueFree().disabled).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", original);
    }
  });
});
