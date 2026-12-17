import { describe, expect, it } from "vitest";
import { matchesEmailWatcher } from "./watchers.js";

describe("matchesEmailWatcher", () => {
  const baseEmail = {
    id: "e1",
    direction: "inbound",
    fromAddress: "Sarah <sarah@acme-team.com>",
    toAddress: "me@mydomain.com",
    subject: "Re: Partnership Proposal",
    plainBody: "Sounds great, let's meet tomorrow at 2pm.",
  };

  it("matches by sender domain and subject substring (case-insensitive)", () => {
    expect(
      matchesEmailWatcher(
        {
          enabled: true,
          fromFilter: "@acme-team.com",
          subjectFilter: "partnership",
          toFilter: "",
          maxTriggers: null,
          triggerCount: 0,
        },
        baseEmail,
        ["me@mydomain.com"],
      ),
    ).toBe(true);
  });

  it("ignores emails from our own address to prevent auto-reply loops", () => {
    expect(
      matchesEmailWatcher(
        {
          enabled: true,
          fromFilter: "@mydomain.com",
          subjectFilter: "",
          toFilter: "",
          maxTriggers: null,
          triggerCount: 0,
        },
        { ...baseEmail, fromAddress: "Me <me@mydomain.com>" },
        ["me@mydomain.com"],
      ),
    ).toBe(false);
  });

  it("respects maxTriggers and enabled flag", () => {
    expect(
      matchesEmailWatcher(
        {
          enabled: true,
          fromFilter: "sarah@acme-team.com",
          subjectFilter: "",
          toFilter: "",
          maxTriggers: 1,
          triggerCount: 1,
        },
        baseEmail,
      ),
    ).toBe(false);
  });
});
