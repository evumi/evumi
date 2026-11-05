import { Elysia } from "elysia";
import { SDK_SCOPES, sdkResourceIdentifier } from "@evumi/auth/server";
import type { ServerServices } from "../services";
import {
  IDENTITY_KEY_MISSING,
  ensureInstanceIdentity,
  identityKey,
  signEnrollmentProof,
  type InstanceIdentity,
} from "../services/instance-identity";

const SDK_API_VERSION = "1.0";
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function wellKnownModule(
  services: ServerServices,
  encryptionKey = identityKey(),
) {
  const { appUrl } = services.config;
  let identity: InstanceIdentity | undefined;
  const instance = () => (identity ??= ensureInstanceIdentity(services.db, encryptionKey));
  if (encryptionKey.length === 32) instance();

  return new Elysia({ name: "evumi-well-known", aot: false }).get("/.well-known/evumi", ({ query, set }) => {
    const nonce = query.enrollment_nonce;
    if (nonce !== undefined && !NONCE_PATTERN.test(nonce)) {
      set.status = 400;
      return { error: "invalid_enrollment_nonce" };
    }
    if (encryptionKey.length !== 32) {
      set.status = 503;
      set.headers["cache-control"] = "no-store";
      return { error: "instance_identity_unavailable", message: IDENTITY_KEY_MISSING };
    }
    set.headers["cache-control"] = nonce === undefined ? "public, max-age=300" : "no-store";
    const current = instance();
    const document = {
      instance_id: current.instanceId,
      issuer: new URL("/api/auth", appUrl).href,
      app_url: appUrl,
      sdk_api: { base: new URL("/api/sdk/v1", appUrl).href, versions: [SDK_API_VERSION] },
      oauth: {
        authorization_server: new URL("/.well-known/oauth-authorization-server/api/auth", appUrl).href,
        resource: sdkResourceIdentifier(appUrl),
        scopes: SDK_SCOPES,
        registration: { dynamic: true, token_endpoint_auth_methods: ["client_secret_basic", "private_key_jwt"] },
      },
      enrollment: { hosts: ["berth"] },
    };
    if (nonce === undefined) return document;
    return {
      ...document,
      enrollment_proof: signEnrollmentProof(current, {
        nonce,
        instance_id: current.instanceId,
        app_url: appUrl,
        iat: Math.floor(Date.now() / 1000),
      }),
    };
  });
}
