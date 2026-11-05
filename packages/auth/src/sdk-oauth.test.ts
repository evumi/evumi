import { test, expect } from "bun:test";
import { ControlDatabase } from "@evumi/db";
import { createAuth } from "./server";

const origin = "http://localhost:8787";
const callback = "https://berth.example.test/api/v1/analytics/oauth/callback";

function fixture() {
  const db = new ControlDatabase(":memory:");
  const auth = createAuth(db, {
    appUrl: origin,
    authSecret: crypto.randomUUID() + crypto.randomUUID(),
    allowSignup: true,
    sendOtp: null,
  });
  const register = (body: Record<string, unknown>) =>
    auth.handler(
      new Request(origin + "/api/auth/oauth2/register", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-evumi-client-ip": `198.18.${(Math.random() * 256) | 0}.${(Math.random() * 256) | 0}`,
        },
        body: JSON.stringify(body),
      }),
    );
  return { db, register };
}

const sdkHost = { software_id: "evumi-analytics-host", redirect_uris: [callback] };

async function expectRejected(response: Response) {
  expect(response.status).toBe(400);
  expect((await response.json()).error).toBe("invalid_client_metadata");
}

test("SDK host registration is accepted with the confidential-client policy applied", async () => {
  const { db, register } = fixture();
  try {
    const response = await register(sdkHost);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      token_endpoint_auth_method: "client_secret_basic",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "reports:read offline_access",
      redirect_uris: [callback],
    });
  } finally {
    db.close();
  }
});

test("SDK host may request sites:write alongside reports:read", async () => {
  const { db, register } = fixture();
  try {
    const response = await register({ ...sdkHost, scope: "reports:read sites:write offline_access" });
    expect(response.status).toBe(201);
    expect((await response.json()).scope.split(" ").sort()).toEqual(["offline_access", "reports:read", "sites:write"]);
  } finally {
    db.close();
  }
});

test("SDK host with an unsupported token endpoint auth method is rejected", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ ...sdkHost, token_endpoint_auth_method: "none" }));
  } finally {
    db.close();
  }
});

test("SDK host with grant types outside authorization_code and refresh_token is rejected", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ ...sdkHost, grant_types: ["client_credentials"] }));
    await expectRejected(await register({ ...sdkHost, grant_types: ["authorization_code"] }));
  } finally {
    db.close();
  }
});

test("SDK host with a non-code response type is rejected", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ ...sdkHost, response_types: ["token"] }));
  } finally {
    db.close();
  }
});

test("SDK host scopes outside the SDK set are rejected", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ ...sdkHost, scope: "reports:read analytics:read" }));
  } finally {
    db.close();
  }
});

test("SDK host redirect URIs must be HTTPS, or loopback HTTP only for native clients in development", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ ...sdkHost, redirect_uris: ["http://berth.example.test/cb"] }));
    await expectRejected(await register({ ...sdkHost, redirect_uris: [callback + "#fragment"] }));
    await expectRejected(await register({ ...sdkHost, redirect_uris: ["http://localhost:3000/cb"] }));
    const native = await register({ ...sdkHost, application_type: "native", redirect_uris: ["http://localhost:3000/cb"] });
    expect(native.status).toBe(201);
  } finally {
    db.close();
  }
});

test("non-SDK registrations cannot request SDK-only scopes", async () => {
  const { db, register } = fixture();
  try {
    await expectRejected(await register({ redirect_uris: [callback], scope: "reports:read" }));
    await expectRejected(await register({ redirect_uris: [callback], scope: "sites:write" }));
    const mcp = await register({ redirect_uris: [callback], scope: "analytics:read" });
        expect(mcp.status).toBe(201);
        const scopes = (await mcp.json()).scope.split(" ");
        expect(scopes).toContain("analytics:read");
        expect(scopes).not.toContain("reports:read");
        expect(scopes).not.toContain("sites:write");
  } finally {
    db.close();
  }
});
