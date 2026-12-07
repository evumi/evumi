import { describe, expect, test } from "bun:test";
import {
  maxShareLinkNameLength,
  maxShareLinkPasswordLength,
  minShareLinkPasswordLength,
  shareLinkLockedPeriods,
  validCreateShareLinkInput,
} from "./share-links";

describe("validCreateShareLinkInput", () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);

  test("accepts a minimal link with defaults", () => {
    expect(validCreateShareLinkInput({ name: "  Investor deck  " }, now)).toEqual({
      name: "Investor deck",
      password: null,
      segmentId: null,
      lockedPeriod: null,
      allowEmbed: false,
      expiresAt: null,
    });
  });

  test("accepts all optional fields when valid", () => {
    const expiresAt = now + 7 * 86_400_000;
    expect(
      validCreateShareLinkInput(
        {
          name: "Q4 Marketing Report",
          password: "secret-passphrase",
          segmentId: "seg-123",
          lockedPeriod: "28d",
          allowEmbed: true,
          expiresAt,
        },
        now,
      ),
    ).toEqual({
      name: "Q4 Marketing Report",
      password: "secret-passphrase",
      segmentId: "seg-123",
      lockedPeriod: "28d",
      allowEmbed: true,
      expiresAt,
    });
  });

  test("accepts ISO expiration strings and every documented locked period", () => {
    for (const period of shareLinkLockedPeriods) {
      expect(
        validCreateShareLinkInput({ name: "Link", lockedPeriod: period }, now)
          .lockedPeriod,
      ).toBe(period);
    }
    const iso = new Date(now + 86_400_000).toISOString();
    expect(
      validCreateShareLinkInput({ name: "Expiring", expiresAt: iso }, now)
        .expiresAt,
    ).toBe(now + 86_400_000);
  });

  test("rejects invalid names, passwords, periods, booleans, expirations, and unknown fields", () => {
    const badInputs: unknown[] = [
      null,
      [],
      {},
      { name: "" },
      { name: "   " },
      { name: "a".repeat(maxShareLinkNameLength + 1) },
      { name: "bad\nname" },
      { name: "Ok", password: "a".repeat(minShareLinkPasswordLength - 1) },
      { name: "Ok", password: "a".repeat(maxShareLinkPasswordLength + 1) },
      { name: "Ok", password: "      " },
      { name: "Ok", password: "valid\0pass" },
      { name: "Ok", lockedPeriod: "custom" },
      { name: "Ok", lockedPeriod: "999d" },
      { name: "Ok", allowEmbed: "true" },
      { name: "Ok", expiresAt: now - 1 },
      { name: "Ok", expiresAt: now },
      { name: "Ok", expiresAt: now + 11 * 366 * 86_400_000 },
      { name: "Ok", segmentId: "x".repeat(201) },
      { name: "Ok", extraField: true },
    ];
    for (const input of badInputs) {
      expect(() => validCreateShareLinkInput(input, now)).toThrow();
    }
  });
});
