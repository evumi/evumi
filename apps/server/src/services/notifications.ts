import { createHmac } from "node:crypto";
import {
  HttpError,
  object,
  string,
  notificationIds,
  notificationProviderDescriptors,
  validNotificationProvider,
  validNotificationRule,
  validProviderParameters,
  type NotificationChannel,
  type NotificationRule,
  type ProviderParameters,
  type NotificationProvider,
  type NotificationScope,
} from "@evumi/shared";
import { emailLimitSettings, type ControlDatabase } from "@evumi/db";
import { authEmailConfig } from "@evumi/auth/server";
import {
  authorizeNotification,
  type NotificationActor,
} from "./notification-access";
import { seal, unseal } from "./sealed-credentials";

type Credential = {
  id: string;
  teamId: string;
  provider: NotificationProvider;
  ciphertext: string;
  version: number;
};
const channelProjection =
  "id,team_id teamId,name,provider,credential_id credentialId,parameters,site_ids siteIds,status,version,created_at createdAt,updated_at updatedAt";
const ruleProjection =
  "id,team_id teamId,name,config,status,version,user_id userId,grant_id grantId,next_run_at nextRunAt,last_state lastState,created_at createdAt,updated_at updatedAt";
const parseChannel = (row: any): NotificationChannel => ({
  ...row,
  parameters: JSON.parse(row.parameters),
  siteIds: JSON.parse(row.siteIds),
});
const parseRule = (row: any): NotificationRule => ({
  ...row,
  config: JSON.parse(row.config),
});
export type NotificationListOptions = {
  search?: string;
  status?: string;
  sort?: string;
  direction?: string;
  limit?: number;
  offset?: number;
};

export class NotificationService {
  constructor(
    readonly db: ControlDatabase,
    private encryptionKey: () => string | undefined = () =>
      process.env.TOKEN_ENCRYPTION_KEY,
    private emailAvailable: () => boolean = () => !!authEmailConfig(),
  ) {}
  private key() {
    const raw = this.encryptionKey(),
      key = raw ? Buffer.from(raw, "base64") : null;
    if (!key || key.length !== 32)
      throw new HttpError(
        503,
        "Configure TOKEN_ENCRYPTION_KEY before storing notification credentials",
      );
    return key;
  }
  audit(actor: NotificationActor, teamId: string, action: string, id: string) {
    const grant = actor.clientId
      ? authorizeNotification(this.db, actor, teamId, [])
      : null;
    this.db.sqlite
      .query("INSERT INTO notification_audit VALUES (?,?,?,?,?,?,?)")
      .run(
        crypto.randomUUID(),
        teamId,
        actor.userId,
        grant?.id ?? null,
        action,
        id,
        Date.now(),
      );
  }
  authorize(
    actor: NotificationActor,
    teamId: string,
    scopes: (NotificationScope | "analytics:read")[],
    sites: string[] = [],
    channels: string[] = [],
    create = false,
  ) {
    return authorizeNotification(
      this.db,
      actor,
      teamId,
      scopes,
      sites,
      channels,
      create,
    );
  }
  idempotent<T>(
    actor: NotificationActor,
    teamId: string,
    action: string,
    key: unknown,
    input: unknown,
    mutation: () => T,
    authorizeReplay?: (result: T) => void,
  ): T {
    const id = string(key, "idempotencyKey", 128);
    const identity = actor.userId + ":" + (actor.clientId || "web");
    // Keyed digest avoids storing secret-bearing request bodies or offline token hashes.
    const fingerprint = createHmac("sha256", this.key())
      .update(JSON.stringify(input))
      .digest("hex");
    return this.db.sqlite.transaction(() => {
      const row = this.db.sqlite
        .query<
          { fingerprint: string; result: string },
          [string, string, string, string]
        >("SELECT fingerprint,result FROM notification_idempotency WHERE team_id=? AND actor=? AND action=? AND key=?")
        .get(teamId, identity, action, id);
      if (row) {
        if (row.fingerprint !== fingerprint)
          throw new HttpError(
            409,
            "Idempotency key was used with different parameters",
          );
        const result = JSON.parse(row.result) as T;
        authorizeReplay?.(result);
        return result;
      }
      const result = mutation();
      this.db.sqlite
        .query("INSERT INTO notification_idempotency VALUES (?,?,?,?,?,?,?)")
        .run(
          teamId,
          identity,
          action,
          id,
          fingerprint,
          JSON.stringify(result),
          Date.now(),
        );
      return result;
    })();
  }
  credential(teamId: string, id: string): Credential {
    const row = this.db.sqlite
      .query<
        Credential,
        [string, string]
      >("SELECT id,team_id teamId,provider,ciphertext,version FROM notification_credentials WHERE team_id=? AND id=?")
      .get(teamId, id);
    if (!row) throw new HttpError(404, "Credential not found");
    return row;
  }
  private authorizeCredentialReference(
    actor: NotificationActor,
    teamId: string,
    id: string,
  ) {
    const linked = this.db.sqlite
      .query<
        any,
        [string, string]
      >(`SELECT ${channelProjection} FROM notification_channels WHERE team_id=? AND credential_id=?`)
      .all(teamId, id)
      .map(parseChannel);
    this.authorize(
      actor,
      teamId,
      ["notifications:credentials:write"],
      linked.flatMap((c) => c.siteIds),
      linked.map((c) => c.id),
      !linked.length,
    );
    if (actor.clientId && !linked.length) {
      const owner = this.db.sqlite
        .query<
          { created_by: string },
          [string, string]
        >("SELECT created_by FROM notification_credentials WHERE id=? AND team_id=?")
        .get(id, teamId);
      if (owner?.created_by !== actor.userId)
        throw new HttpError(
          403,
          "Credential is outside this connection's grant",
        );
    }
  }
  credentialParameters(
    row: Credential,
    allowUnboundBark = false,
  ): ProviderParameters {
    try {
      const values = unseal<ProviderParameters>(
        row.ciphertext,
        this.key(),
        `notifications:${row.teamId}:${row.id}:${row.provider}`,
      );
      if (row.provider === "bark" && !values.serverUrl && !allowUnboundBark)
        throw new HttpError(
          409,
          "Re-enter the Bark endpoint and device key to bind this credential",
        );
      // Older Telegram credentials could only use the hard-coded official endpoint.
      if (row.provider === "telegram" && !values.serverUrl)
        values.serverUrl = "https://api.telegram.org";
      return values;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Notification credentials cannot be decrypted");
    }
  }
  private secretFields(
    provider: NotificationProvider,
    input: unknown,
    partial = false,
  ) {
    const fields = notificationProviderDescriptors
      .find((p) => p.id === provider)!
      .fields.filter((f) => f.secret);
    const values = validProviderParameters(provider, input, true);
    if (!partial)
      for (const field of fields)
        if (field.default && !values[field.key])
          values[field.key] = field.default;
    if (Object.keys(values).some((key) => !fields.some((f) => f.key === key)))
      throw new HttpError(
        400,
        "Credential parameters contain a non-secret field",
      );
    if (!partial)
      for (const f of fields)
        if (f.required && !values[f.key])
          throw new HttpError(400, `${f.key}: required`);
    return values;
  }
  createCredential(actor: NotificationActor, teamId: string, input: unknown) {
    this.authorize(
      actor,
      teamId,
      ["notifications:credentials:write"],
      [],
      [],
      true,
    );
    const raw = object(input),
      provider = validNotificationProvider(raw.provider),
      parameters = this.secretFields(provider, raw.parameters);
    return this.idempotent(
      actor,
      teamId,
      "credential.create",
      raw.idempotencyKey,
      raw,
      () => {
        const id = crypto.randomUUID(),
          now = Date.now();
        this.db.sqlite
          .query(
            "INSERT INTO notification_credentials VALUES (?,?,?,?,1,?,?,?)",
          )
          .run(
            id,
            teamId,
            provider,
            seal(
              parameters,
              this.key(),
              `notifications:${teamId}:${id}:${provider}`,
            ),
            actor.userId,
            now,
            now,
          );
        this.audit(actor, teamId, "credential.created", id);
        return { id, provider, version: 1, configured: true };
      },
    );
  }
  rotateCredential(
    actor: NotificationActor,
    teamId: string,
    id: string,
    input: unknown,
  ) {
    const raw = object(input),
      row = this.credential(teamId, id);
    const linked = this.db.sqlite
      .query<
        any,
        [string, string]
      >(`SELECT ${channelProjection} FROM notification_channels WHERE team_id=? AND credential_id=?`)
      .all(teamId, id)
      .map(parseChannel);
    this.authorize(
      actor,
      teamId,
      [
        "notifications:credentials:write",
        ...(linked.some((c) => c.status === "active")
          ? ["notifications:send" as const]
          : []),
      ],
      linked.flatMap((c) => c.siteIds),
      linked.map((c) => c.id),
      !linked.length,
    );
    this.authorizeCredentialReference(actor, teamId, id);
    if (row.version !== raw.version)
      throw new HttpError(409, "Credential changed; reload before saving");
    const patch = this.secretFields(row.provider, raw.parameters ?? {}, true),
      previous = this.credentialParameters(row, true),
      values = { ...previous, ...patch };
    if (
      row.provider === "bark" &&
      (!previous.serverUrl ||
        (patch.serverUrl &&
          new URL(String(patch.serverUrl)).origin !==
            new URL(String(previous.serverUrl)).origin)) &&
      (!patch.serverUrl || !patch.deviceKey)
    )
      throw new HttpError(
        400,
        "Changing the Bark endpoint requires re-entering the device key",
      );
    // The bot token travels in the endpoint's URL path: never send it to a new origin unasked.
    if (
      (row.provider === "telegram" || row.provider === "honk") &&
      patch.serverUrl &&
      new URL(String(patch.serverUrl)).origin !==
        new URL(String(previous.serverUrl)).origin &&
      !patch.token
    )
      throw new HttpError(
        400,
        `Changing the ${row.provider === "honk" ? "Honk" : "Telegram"} endpoint requires re-entering the bot token`,
      );
    if (raw.clear !== undefined) {
      const fields = notificationProviderDescriptors.find(
        (p) => p.id === row.provider,
      )!.fields;
      if (
        !Array.isArray(raw.clear) ||
        raw.clear.some(
          (k) =>
            typeof k !== "string" ||
            !fields.some((f) => f.key === k && f.secret && !f.required),
        )
      )
        throw new HttpError(
          400,
          "Only optional credential fields can be cleared",
        );
      for (const key of raw.clear) delete values[key as string];
    }
    this.secretFields(row.provider, values);
    return this.db.sqlite.transaction(() => {
      if (
        !this.db.sqlite
          .query(
            "UPDATE notification_credentials SET ciphertext=?,version=version+1,updated_at=? WHERE id=? AND version=?",
          )
          .run(
            seal(
              values,
              this.key(),
              `notifications:${teamId}:${id}:${row.provider}`,
            ),
            Date.now(),
            id,
            row.version,
          ).changes
      )
        throw new HttpError(409, "Credential changed; reload before saving");
      this.audit(actor, teamId, "credential.rotated", id);
      return {
        id,
        provider: row.provider,
        version: row.version + 1,
        configured: true,
      };
    })();
  }
  channel(teamId: string, id: string) {
    const row = this.db.sqlite
      .query<
        any,
        [string, string]
      >(`SELECT ${channelProjection} FROM notification_channels WHERE team_id=? AND id=?`)
      .get(teamId, id);
    if (!row) throw new HttpError(404, "Channel not found");
    return parseChannel(row);
  }
  getChannel(actor: NotificationActor, teamId: string, id: string) {
    const channel = this.channel(teamId, id);
    this.authorize(actor, teamId, ["notifications:read"], channel.siteIds, [
      id,
    ]);
    return this.channelView(channel);
  }
  channelView(channel: NotificationChannel) {
    const credential = this.credential(channel.teamId, channel.credentialId);
    const delivery = this.db.sqlite
      .query<
        { updated_at: number; status: string },
        [string, string]
      >("SELECT updated_at,status FROM notification_deliveries WHERE team_id=? AND channel_id=? ORDER BY created_at DESC,id DESC LIMIT 1")
      .get(channel.teamId, channel.id);
    const parameters = { ...channel.parameters };
    if (channel.provider === "bark") delete parameters.serverUrl;
    const recipient =
      channel.provider === "email"
        ? String(this.credentialParameters(credential).email ?? "")
        : "";
    return {
      ...channel,
      parameters,
      lastDelivery: delivery?.updated_at ?? null,
      lastDeliveryStatus: delivery?.status ?? null,
      credentialVersion: credential.version,
      configured: true,
      destination:
        channel.provider === "telegram"
          ? String(channel.parameters.chatId)
          : channel.provider === "email"
            ? maskEmail(recipient)
            : "Configured HTTPS endpoint",
    };
  }
  private checkEmailChannelLimit(teamId: string, existingId?: string) {
    const limit = emailLimitSettings(this.db).teamEmailChannels;
    const used = this.db.sqlite
      .query<{ count: number }, [string, string]>(
        "SELECT count(*) count FROM notification_channels WHERE team_id=? AND provider='email' AND status<>'archived' AND id<>?",
      )
      .get(teamId, existingId ?? "")!.count;
    if (used >= limit)
      throw new HttpError(
        409,
        limit
          ? "This team has reached its email channel limit; archive one first"
          : "Email channels are disabled by the instance administrator",
      );
  }
  createChannel(actor: NotificationActor, teamId: string, input: unknown) {
    const raw = object(input),
      provider = validNotificationProvider(raw.provider),
      sites = notificationIds(raw.siteIds, "siteIds");
    this.authorize(
      actor,
      teamId,
      [
        "notifications:write",
        "notifications:credentials:write",
        ...(raw.status === "active" ? ["notifications:send" as const] : []),
      ],
      sites,
      [],
      true,
    );
    if (
      raw.status !== undefined &&
      !["active", "paused"].includes(String(raw.status))
    )
      throw new HttpError(400, "Invalid channel status");
    const name = string(raw.name, "name", 100),
      supplied = validProviderParameters(provider, raw.parameters ?? {}, true);
    if (provider === "email" && !this.emailAvailable())
      throw new HttpError(
        503,
        "Email delivery is not configured on this deployment (RESEND_API_KEY and EMAIL_FROM)",
      );
    return this.idempotent(
      actor,
      teamId,
      "channel.create",
      raw.idempotencyKey,
      raw,
      () => {
        // Check inside the transaction, including when reusing a credential.
        if (provider === "email") this.checkEmailChannelLimit(teamId);
        let credentialId: string;
        const fields = notificationProviderDescriptors.find(
          (p) => p.id === provider,
        )!.fields;
        const secrets = Object.fromEntries(
          Object.entries(supplied).filter(([key]) =>
            fields.some((f) => f.key === key && f.secret),
          ),
        );
        if (raw.credentialId) {
          if (Object.keys(secrets).length)
            throw new HttpError(
              400,
              "Use credentialId or secret parameters, not both",
            );
          const row = this.credential(
            teamId,
            string(raw.credentialId, "credentialId"),
          );
          this.authorizeCredentialReference(actor, teamId, row.id);
          if (row.provider !== provider)
            throw new HttpError(400, "Credential provider mismatch");
          credentialId = row.id;
        } else
          credentialId = this.createCredential(actor, teamId, {
            provider,
            parameters: secrets,
            idempotencyKey: createHmac("sha256", this.key())
              .update(`channel:${raw.idempotencyKey}`)
              .digest("hex"),
          }).id;
        const parameters = Object.fromEntries(
          Object.entries(supplied).filter(
            ([key]) => !fields.some((f) => f.key === key && f.secret),
          ),
        );
        const merged = validProviderParameters(provider, {
          ...parameters,
          ...this.credentialParameters(this.credential(teamId, credentialId)),
        });
        for (const f of fields)
          if (!f.secret && merged[f.key] !== undefined)
            parameters[f.key] = merged[f.key]!;
        const id = crypto.randomUUID(),
          now = Date.now();
        this.db.sqlite
          .query(
            "INSERT INTO notification_channels VALUES (?,?,?,?,?,?,?,?,1,?,?)",
          )
          .run(
            id,
            teamId,
            name,
            provider,
            credentialId,
            JSON.stringify(parameters),
            JSON.stringify(sites),
            String(raw.status || "paused"),
            now,
            now,
          );
        this.audit(actor, teamId, "channel.created", id);
        return this.channelView(this.channel(teamId, id));
      },
    );
  }
  updateChannel(
    actor: NotificationActor,
    teamId: string,
    id: string,
    input: unknown,
  ) {
    const raw = object(input),
      channel = this.channel(teamId, id);
    const sites =
      raw.siteIds === undefined
        ? channel.siteIds
        : notificationIds(raw.siteIds, "siteIds");
    const status = raw.status ?? channel.status;
    if (
      !["active", "paused", "archived"].includes(String(status)) ||
      channel.status === "archived"
    )
      throw new HttpError(400, "Invalid channel status");
    this.authorize(
      actor,
      teamId,
      [
        "notifications:write",
        ...(status === "active" ? ["notifications:send" as const] : []),
        ...(raw.parameters !== undefined ||
        raw.siteIds !== undefined ||
        raw.credentialId !== undefined ||
        raw.credentialPatch !== undefined
          ? ["notifications:credentials:write" as const]
          : []),
      ],
      [...new Set([...channel.siteIds, ...sites])],
      [id],
    );
    if (raw.version !== channel.version)
      throw new HttpError(409, "Channel changed; reload before saving");
    const name =
      raw.name === undefined ? channel.name : string(raw.name, "name", 100);
    const publicParameters = { ...channel.parameters };
    if (channel.provider === "bark") delete publicParameters.serverUrl;
    const parameters = {
      ...publicParameters,
      ...validProviderParameters(channel.provider, raw.parameters ?? {}, true),
    };
    const fields = notificationProviderDescriptors.find(
      (p) => p.id === channel.provider,
    )!.fields;
    if (
      Object.keys(parameters).some((key) =>
        fields.some((f) => f.key === key && f.secret),
      )
    )
      throw new HttpError(
        400,
        "Use rotate_notification_credential to change secret fields",
      );
    if (raw.clear !== undefined) {
      if (
        !Array.isArray(raw.clear) ||
        raw.clear.some(
          (k) => !fields.some((f) => f.key === k && !f.secret && !f.required),
        )
      )
        throw new HttpError(400, "Only optional parameters can be cleared");
      for (const key of raw.clear) delete parameters[String(key)];
    }
    const credentialId =
      raw.credentialId === undefined
        ? channel.credentialId
        : string(raw.credentialId, "credentialId");
    const credential = this.credential(teamId, credentialId);
    if (raw.credentialId !== undefined)
      this.authorizeCredentialReference(actor, teamId, credentialId);
    if (credential.provider !== channel.provider)
      throw new HttpError(400, "Credential provider mismatch");
    return this.db.sqlite.transaction(() => {
      if (channel.provider === "email" && status === "active") {
        this.checkEmailChannelLimit(teamId, id);
        if (!this.emailAvailable())
          throw new HttpError(
            503,
            "Email delivery is not configured on this deployment (RESEND_API_KEY and EMAIL_FROM)",
          );
      }
      if (raw.credentialPatch !== undefined)
        this.rotateCredential(actor, teamId, credentialId, raw.credentialPatch);
      if (
        status === "active" ||
        raw.parameters !== undefined ||
        raw.credentialId !== undefined ||
        raw.credentialPatch !== undefined
      )
        validProviderParameters(channel.provider, {
          ...parameters,
          ...this.credentialParameters(this.credential(teamId, credentialId)),
        });
      if (
        !this.db.sqlite
          .query(
            "UPDATE notification_channels SET name=?,parameters=?,credential_id=?,site_ids=?,status=?,version=version+1,updated_at=? WHERE id=? AND version=?",
          )
          .run(
            name,
            JSON.stringify(parameters),
            credentialId,
            JSON.stringify(sites),
            String(status),
            Date.now(),
            id,
            channel.version,
          ).changes
      )
        throw new HttpError(409, "Channel changed; reload before saving");
      this.audit(
        actor,
        teamId,
        `channel.${status === "archived" ? "archived" : "updated"}`,
        id,
      );
      return this.channelView(this.channel(teamId, id));
    })();
  }
  rule(teamId: string, id: string) {
    const row = this.db.sqlite
      .query<
        any,
        [string, string]
      >(`SELECT ${ruleProjection} FROM notification_rules WHERE team_id=? AND id=?`)
      .get(teamId, id);
    if (!row) throw new HttpError(404, "Rule not found");
    return {
      ...parseRule(row),
      authorizationRevoked: !!this.db.sqlite
        .query(
          "SELECT 1 FROM notification_revoked_ownership WHERE resource_id=?",
        )
        .get(id),
    };
  }
  getRule(actor: NotificationActor, teamId: string, id: string) {
    const rule = this.rule(teamId, id);
    this.authorize(
      actor,
      teamId,
      ["notifications:read"],
      rule.config.siteIds,
      rule.config.channelIds,
    );
    return rule;
  }
  saveRule(
    actor: NotificationActor,
    teamId: string,
    input: unknown,
    id?: string,
  ) {
    const raw = object(input),
      existing = id ? this.rule(teamId, id) : undefined;
    const status = raw.status ?? existing?.status ?? "draft";
    if (
      !["draft", "active", "paused", "archived"].includes(String(status)) ||
      existing?.status === "archived"
    )
      throw new HttpError(400, "Invalid rule status");
    // Allow archiving a paused rule whose sites were pruned by site deletion without requiring new sites.
    const archivingEmptyRule =
      !!existing &&
      status === "archived" &&
      raw.config === undefined &&
      existing.config.siteIds.length === 0;
    const config = archivingEmptyRule
      ? existing.config
      : validNotificationRule(raw.config ?? existing?.config);
    const sites = [
        ...new Set([...(existing?.config.siteIds || []), ...config.siteIds]),
      ],
      channels = [
        ...new Set([
          ...(existing?.config.channelIds || []),
          ...config.channelIds,
        ]),
      ];
    const grant = this.authorize(
      actor,
      teamId,
      [
        "notifications:write",
        ...(status === "active"
          ? ["notifications:send" as const, "analytics:read" as const]
          : []),
      ],
      sites,
      channels,
    );
    const stopping =
      existing &&
      raw.config === undefined &&
      ["paused", "archived"].includes(String(status));
    for (const channelId of stopping ? [] : config.channelIds) {
      const channel = this.channel(teamId, channelId);
      if (
        channel.status === "archived" ||
        config.siteIds.some((site) => !channel.siteIds.includes(site))
      )
        throw new HttpError(400, "Channel does not allow all selected sites");
      if (status === "active" && channel.status !== "active")
        throw new HttpError(
          409,
          "Enable the notification channel before activating the rule",
        );
    }
    const name =
      raw.name === undefined && existing
        ? existing.name
        : string(raw.name, "name", 100);
    if (existing && raw.version !== existing.version)
      throw new HttpError(409, "Rule changed; reload before saving");
    if (raw.takeOwnership && actor.clientId)
      throw new HttpError(
        403,
        "Schedule takeover requires the web administrator",
      );
    if (
      existing &&
      this.db.sqlite
        .query(
          "SELECT 1 FROM notification_revoked_ownership WHERE resource_id=?",
        )
        .get(existing.id) &&
      !(raw.takeOwnership && !actor.clientId) &&
      !["paused", "archived"].includes(String(status))
    )
      throw new HttpError(
        403,
        "Schedule takeover requires the web administrator",
      );
    const mutate = () => {
      if (existing && raw.takeOwnership && !actor.clientId)
        this.db.sqlite
          .query(
            "DELETE FROM notification_revoked_ownership WHERE resource_id=?",
          )
          .run(existing.id);
      const ruleId = id || crypto.randomUUID(),
        now = Date.now();
      if (existing) {
        if (
          !this.db.sqlite
            .query(
              "UPDATE notification_rules SET name=?,config=?,status=?,version=version+1,user_id=?,grant_id=?,next_run_at=?,occurrence_at=NULL,last_state=NULL,consecutive=0,last_sent_at=NULL,alerting=0,updated_at=? WHERE id=? AND version=?",
            )
            .run(
              name,
              JSON.stringify(config),
              String(status),
              raw.takeOwnership || actor.clientId
                ? actor.userId
                : existing.userId,
              raw.takeOwnership
                ? null
                : actor.clientId
                  ? grant!.id
                  : existing.grantId,
              status === "active" ? now : null,
              now,
              ruleId,
              existing.version,
            ).changes
        )
          throw new HttpError(409, "Rule changed; reload before saving");
      } else
        this.db.sqlite
          .query(
            "INSERT INTO notification_rules(id,team_id,name,config,status,user_id,grant_id,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            ruleId,
            teamId,
            name,
            JSON.stringify(config),
            String(status),
            actor.userId,
            grant?.id ?? null,
            status === "active" ? now : null,
            now,
            now,
          );
      this.audit(
        actor,
        teamId,
        existing ? "rule.updated" : "rule.created",
        ruleId,
      );
      return this.rule(teamId, ruleId);
    };
    return existing
      ? this.db.sqlite.transaction(mutate)()
      : this.idempotent(
          actor,
          teamId,
          "rule.create",
          raw.idempotencyKey,
          raw,
          mutate,
        );
  }
  list(
    actor: NotificationActor,
    teamId: string,
    kind: "channels" | "rules" | "deliveries",
    options: NotificationListOptions = {},
  ) {
    const grant = this.authorize(actor, teamId, ["notifications:read"]);
    const limit = Number(options.limit ?? 25),
      offset = Number(options.offset ?? 0);
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 100000 ||
      String(options.search ?? "").length > 200
    )
      throw new HttpError(400, "Invalid list query");
    const clauses = ["t.team_id=?"],
      params: any[] = [teamId];
    if (kind !== "deliveries" && !options.status)
      clauses.push("t.status!='archived'");
    if (options.status) {
      clauses.push("t.status=?");
      params.push(options.status);
    }
    const name = kind === "deliveries" ? "coalesce(c.name,'')" : "t.name";
    if (options.search) {
      const pattern = "%" + options.search.replace(/[\\%_]/g, "\\$&") + "%";
      if (kind === "deliveries") {
        clauses.push(
          "(t.id LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR nr.name LIKE ? ESCAPE '\\')",
        );
        params.push(pattern, pattern, pattern);
      } else {
        clauses.push(`${name} LIKE ? ESCAPE '\\'`);
        params.push(pattern);
      }
    }
    const siteField =
      kind === "rules"
        ? "json_extract(t.config,'$.siteIds')"
        : kind === "channels"
          ? "t.site_ids"
          : "r.site_ids";
    const channelField =
      kind === "rules"
        ? "json_extract(t.config,'$.channelIds')"
        : "json_array(t." + (kind === "channels" ? "id" : "channel_id") + ")";
    if (grant) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM json_each(${siteField}) s WHERE s.value NOT IN (SELECT value FROM json_each(?)))`,
      );
      params.push(JSON.stringify(grant.siteIds));
      if (grant.channelIds !== "*") {
        clauses.push(
          `NOT EXISTS (SELECT 1 FROM json_each(${channelField}) c WHERE c.value NOT IN (SELECT value FROM json_each(?)))`,
        );
        params.push(JSON.stringify(grant.channelIds));
      }
    }
    const from = `notification_${kind} t${kind === "deliveries" ? " JOIN notification_runs r ON r.id=t.run_id LEFT JOIN notification_channels c ON c.id=t.channel_id AND c.team_id=t.team_id LEFT JOIN notification_rules nr ON nr.id=r.rule_id AND nr.team_id=t.team_id" : ""}`;
    const sort = options.sort ?? (kind === "deliveries" ? "createdAt" : "name"),
      sorts: Record<string, string> = {
        name,
        createdAt: "t.created_at",
        status: "t.status",
        updatedAt: "t.updated_at",
      };
    if (
      !sorts[sort] ||
      (options.direction !== undefined &&
        !["asc", "desc"].includes(options.direction))
    )
      throw new HttpError(400, "Invalid list ordering");
    const where = clauses.join(" AND "),
      total = this.db.sqlite
        .query<
          { n: number },
          any[]
        >(`SELECT count(*) n FROM ${from} WHERE ${where}`)
        .get(...params)!.n;
    const rows = this.db.sqlite
      .query<
        any,
        any[]
      >(`SELECT t.* FROM ${from} WHERE ${where} ORDER BY ${sorts[sort]} ${options.direction === "desc" ? "DESC" : "ASC"},t.id ASC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return {
      rows: rows.map((row) =>
        kind === "channels"
          ? this.channelView(this.channel(teamId, row.id))
          : kind === "rules"
            ? this.rule(teamId, row.id)
            : this.delivery(actor, teamId, row.id, false),
      ),
      total,
      limit,
      offset,
    };
  }
  delivery(
    actor: NotificationActor,
    teamId: string,
    id: string,
    includePayload = false,
  ) {
    const row = this.db.sqlite
      .query<
        any,
        [string, string]
      >("SELECT d.*,r.site_ids,r.rule_id,r.user_id,r.grant_id,r.payload,r.status run_status,r.evidence FROM notification_deliveries d JOIN notification_runs r ON r.id=d.run_id WHERE d.id=? AND d.team_id=?")
      .get(id, teamId);
    if (!row) throw new HttpError(404, "Delivery not found");
    this.authorize(
      actor,
      teamId,
      [
        "notifications:read",
        ...(includePayload ? ["analytics:read" as const] : []),
      ],
      JSON.parse(row.site_ids),
      [row.channel_id],
    );
    const channel = this.channel(teamId, row.channel_id);
    const ruleName = row.rule_id
      ? this.db.sqlite
          .query<
            { name: string },
            [string, string]
          >("SELECT name FROM notification_rules WHERE team_id=? AND id=?")
          .get(teamId, row.rule_id)?.name
      : null;
    return {
      id: row.id,
      teamId,
      channelName: channel.name,
      provider: channel.provider,
      ruleName: ruleName ?? null,
      channelId: row.channel_id,
      ruleId: row.rule_id,
      runId: row.run_id,
      siteIds: JSON.parse(row.site_ids),
      status: row.status,
      attempts: row.attempts,
      errorCode: row.error_code,
      receipt: row.receipt ? JSON.parse(row.receipt) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextAttemptAt: row.next_attempt_at,
      ...(includePayload
        ? {
            payload: row.payload ? JSON.parse(row.payload) : null,
            evidence: row.evidence ? JSON.parse(row.evidence) : null,
          }
        : {}),
    };
  }
}

/** Show enough of a recipient to recognize it without exposing the full address. */
export function maskEmail(email: string) {
  const at = email.lastIndexOf("@");
  if (at < 1) return "Email recipient";
  return `${email[0]}***${email.slice(at)}`;
}
