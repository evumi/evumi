import {
  sitePreferences,
  validatePreferences,
  savePreferences,
  saveGoal,
  deleteGoal,
  siteGoals,
  updateGeneral,
  type ControlDatabase,
} from "@evumi/db";
import {
  HttpError,
  object,
  string,
  validTimezone,
  validGoal,
  goalSignature,
  type SitePreferences,
} from "@evumi/shared";
import { canonical, sha, type CeConfig } from "@evumi/imports/ce";

type PreferenceKey =
  | "blockedIPs"
  | "blockedCountries"
  | "blockedPages"
  | "blockedHostnames"
  | "allowedHostnames"
  | "trackerFeatures";
type Goal = { id: string; name: string; kind: "event" | "page"; value: string };
type Item = {
  key: string;
  type: "goal" | "timezone" | PreferenceKey;
  label: string;
  before: unknown;
  after: unknown;
  state: "add" | "update" | "unchanged" | "conflict" | "unsupported";
  reason?: string;
};
type Change = Pick<Item, "key" | "type" | "label" | "before" | "after"> & {
  targetId?: string;
};
type Application = {
  run_id: string;
  preview_token: string;
  selected_keys: string;
  changes: string;
  applied_at: number;
  rolled_back_at: number | null;
};
export type CeConfigurationSource = {
  sourceSiteId: string;
  checksum: string;
  config: CeConfig;
};
export type CeConfigurationPreview = {
  token: string;
  sourceDomain: string;
  items: Item[];
  notices: string[];
  missingTables: string[];
  missingColumns: Record<string, string[]>;
};
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const preferenceKeys: PreferenceKey[] = [
  "blockedIPs",
  "blockedCountries",
  "blockedPages",
  "blockedHostnames",
  "allowedHostnames",
  "trackerFeatures",
];
const goalRules = (db: ControlDatabase, siteId: string) =>
  siteGoals(db, siteId).sort((a, b) => a.id.localeCompare(b.id));
const authority = (db: ControlDatabase, actor: string, siteId: string) => {
  const site = db.site(actor, siteId);
  db.requireTeamAdmin(actor, site.teamId);
  return site;
};
function application(db: ControlDatabase, siteId: string, runId: string) {
  return db.sqlite
    .query<
      Application,
      [string, string]
    >("SELECT * FROM ce_config_applications WHERE site_id=? AND run_id=?")
    .get(siteId, runId);
}
export function ceConfigurationApplication(
  db: ControlDatabase,
  actor: string,
  siteId: string,
  runId: string,
) {
  authority(db, actor, siteId);
  const a = application(db, siteId, runId);
  if (!a) return null;
  const changes: Change[] = JSON.parse(a.changes),
    prefs = sitePreferences(db, siteId),
    goals = goalRules(db, siteId);
  const timezone = db.site(actor, siteId).timezone;
  const conflicts = changes
    .filter((c) => {
      const current =
        c.type === "goal"
          ? goals.find((g) => g.id === c.targetId)
          : c.type === "timezone"
            ? timezone
            : prefs[c.type];
      return !same(current, c.after);
    })
    .map((c) => c.label);
  return {
    state: a.rolled_back_at ? "rolled-back" : "applied",
    appliedAt: a.applied_at,
    rolledBackAt: a.rolled_back_at,
    changes,
    conflicts: a.rolled_back_at ? [] : conflicts,
    canRollback: !a.rolled_back_at && !conflicts.length,
  };
}
/** Does not mutate. Unrepresentable rules are visible, never silently weakened. */
export function previewCeConfiguration(
  db: ControlDatabase,
  actor: string,
  siteId: string,
  runId: string,
  source: CeConfigurationSource,
): CeConfigurationPreview {
  const site = authority(db, actor, siteId),
    prefs = sitePreferences(db, siteId),
    goals = goalRules(db, siteId);
  const config = source.config,
    rows = (table: string) =>
      (config.tables[table] || []).filter(
        (r) => r.site_id === source.sourceSiteId,
      );
  const origin = config.tables.sites?.find((s) => s.id === source.sourceSiteId);
  if (!origin)
    throw new HttpError(422, "CE source site configuration is missing");
  const items: Item[] = [],
    notices: string[] = [
      "目标与屏蔽规则按新增合并；主机名允许列表、脚本选项和时区按所选项替换。域名、团队归属与已有登录权限不变。",
    ];
  const tz = validTimezone(origin.timezone);
  items.push({
    key: "timezone",
    type: "timezone",
    label: "报表时区",
    before: site.timezone,
    after: tz,
    state: tz === site.timezone ? "unchanged" : "update",
  });
  if (rows("goals").length > 1000)
    throw new HttpError(
      422,
      "CE configuration exceeds the 1000 goal preview limit",
    );
  const seen = new Set<string>(),
    sourceNames = new Set<string>();
  for (const [index, r] of rows("goals").entries()) {
    const key = "goal:" + (typeof r.id === "string" ? r.id : index),
      kind = r.event_name ? "event" : "page";
    const item: Item = {
      key,
      type: "goal",
      label:
        typeof r.display_name === "string"
          ? r.display_name
          : String(r.event_name || "Visit " + r.page_path),
      before: null,
      after: null,
      state: "add",
    };
    try {
      const name = string(item.label, "goal name"),
        value = string(
          kind === "event" ? r.event_name : r.page_path,
          "goal rule",
          2000,
        );
      if (kind === "event" && r.page_path != null)
        throw new Error("事件和页面混合规则无效");
      const goal = validGoal({
        name,
        kind,
        value,
        customProps: r.custom_props ?? {},
        ...(r.scroll_threshold != null && r.scroll_threshold !== -1
          ? { scrollThreshold: r.scroll_threshold }
          : {}),
      });
      item.after = goal;
      const signature = goalSignature(goal);
      if (seen.has(key) || seen.has(signature) || sourceNames.has(name))
        throw new Error("源目标的标识、名称或规则重复");
      seen.add(key);
      seen.add(signature);
      sourceNames.add(name);
      const match = goals.find((g) => goalSignature(g) === signature),
        nameMatch = goals.find((g) => g.name === name);
      item.before = match || nameMatch || null;
      if (match) {
        item.state = match.name === name ? "unchanged" : "conflict";
        if (item.state === "conflict")
          item.reason = "本地同规则目标名称不同，请先在目标设置中核对";
      } else if (nameMatch) {
        item.state = "conflict";
        item.reason = "本地已有同名的不同目标";
      } else if (
        goals.length +
          items.filter((i) => i.type === "goal" && i.state === "add").length >=
        1000
      ) {
        item.state = "conflict";
        item.reason = "目标总数超过 1000 项限制";
      }
    } catch (e) {
      item.state = "unsupported";
      item.reason = e instanceof Error ? e.message : "目标配置无效";
    }
    items.push(item);
  }
  const mappings = [
    ["shield_rules_country", "country_code", "blockedCountries", "国家屏蔽"],
    ["shield_rules_ip", "inet", "blockedIPs", "IP 屏蔽"],
    ["shield_rules_page", "page_path", "blockedPages", "页面屏蔽"],
  ] as const;
  for (const [table, field, type, label] of mappings) {
    const rules = rows(table);
    if (!rules.length) continue;
    const item: Item = {
      key: type,
      type,
      label,
      before: prefs[type],
      after: null,
      state: "update",
    };
    try {
      if (rules.some((r) => r.action !== "deny"))
        throw new Error("包含非 deny 规则，需先确认 allow/deny 的完整语义");
      const values = rules.map((r) => {
        if (typeof r[field] !== "string") throw new Error("屏蔽规则缺少有效值");
        return r[field] as string;
      });
      const next = validatePreferences(prefs, {
        [type]: [...new Set([...prefs[type], ...values])],
      });
      item.after = next[type];
      item.state = same(item.before, item.after) ? "unchanged" : "update";
    } catch (e) {
      item.state = "unsupported";
      item.reason = e instanceof Error ? e.message : "规则不受支持";
    }
    items.push(item);
  }
  const hostnameRules = rows("shield_rules_hostname");
  if (hostnameRules.length) {
    const item: Item = {
      key: "allowedHostnames", type: "allowedHostnames", label: "主机名允许列表",
      before: prefs.allowedHostnames, after: null, state: "update",
    };
    try {
      if (hostnameRules.some(rule => !["allow", "deny"].includes(String(rule.action))))
        throw new Error("主机名规则缺少明确的 allow/deny 操作，整组未迁移");
      // CE tests only allow rules when ANY hostname rules exist. Deny-only means reject all.
      const next = validatePreferences(prefs, {
        allowedHostnames: hostnameRules.filter(rule => rule.action === "allow").map(rule => rule.hostname),
      });
      item.after = next.allowedHostnames;
      item.state = same(item.before, item.after) ? "unchanged" : "update";
      notices.push("主机名允许列表按 CE 的 * / ** 匹配并替换当前列表；仍须满足基本设置中的允许域名和其他屏蔽规则。空允许列表会拒绝所有主机名。");
    } catch (e) {
      item.state = "unsupported";
      item.reason = e instanceof Error ? e.message : "主机名规则不受支持";
    }
    items.push(item);
  }
  const trackers = rows("tracker_script_configuration");
  if (trackers.length) {
    const map = {
      outbound_links: "outbound-links",
      file_downloads: "file-downloads",
      tagged_events: "tagged-events",
      pageview_props: "pageview-props",
      hash_based_routing: "hash",
      revenue_tracking: "revenue",
    };
    const item: Item = {
      key: "trackerFeatures",
      type: "trackerFeatures",
      label: "统计脚本选项",
      before: prefs.trackerFeatures,
      after: null,
      state: "update",
    };
    const tracker = trackers[0]!;
    if (
      trackers.length !== 1 ||
      Object.keys(map).some((k) => typeof tracker[k] !== "boolean") ||
      tracker.track_404_pages !== false ||
      tracker.form_submissions !== false
    ) {
      item.state = "unsupported";
      item.reason =
        "脚本配置缺少明确选项，或启用了尚未映射的 404/表单追踪；整组保留，不部分替换";
    } else {
      // Options Plausible CE does not have (Web Vitals) are Evumi's own; applying keeps them.
      const mapped = Object.values(map);
      item.after = [
        ...Object.entries(map)
          .filter(([k]) => tracker[k])
          .map(([, v]) => v),
        ...prefs.trackerFeatures.filter((f) => !mapped.includes(f)),
      ].sort();
      item.state = same([...prefs.trackerFeatures].sort(), item.after)
        ? "unchanged"
        : "update";
      notices.push(
        "应用脚本选项后，需要重新复制安装脚本到网站；不会修改已部署网页。",
      );
    }
    items.push(item);
  }
  const pending = {
    segments: "保存分群",
    weekly_reports: "每周邮件报告",
    monthly_reports: "每月邮件报告",
    shared_links: "共享链接",
  };
  for (const [table, label] of Object.entries(pending))
    if (rows(table).length)
      notices.push(`${label}：${rows(table).length} 项待映射，未应用。`);
  const members = (config.tables.team_memberships || []).filter(
    (r) => r.team_id === origin.team_id,
  ).length;
  const invitations = (config.tables.team_invitations || []).filter(
    (r) => r.team_id === origin.team_id,
  ).length;
  if (members || invitations)
    notices.push(
      `成员 ${members} 项、邀请 ${invitations} 项待单独映射；不创建账户、授予权限或发送邀请。`,
    );
  if (origin.allowed_event_props != null)
    notices.push("自定义属性允许列表尚未映射；不能替换为隐藏列表。");
  if (origin.public === true)
    notices.push(
      "源站点公开可见；Evumi 仍保持当前访问权限，公开与共享配置待迁移。",
    );
  notices.push(...config.rotationRequired.map((v) => `需重新配置：${v}`));
  if (new Set(items.map((i) => i.key)).size !== items.length)
    throw new HttpError(
      422,
      "CE source configuration contains duplicate identifiers",
    );
  const snapshot = {
    site,
    prefs,
    goals,
    source: { siteId: source.sourceSiteId, checksum: source.checksum },
    runId,
    items,
  };
  return {
    token: sha(canonical(snapshot)),
    sourceDomain: String(origin.domain),
    items,
    notices,
    missingTables: config.missingTables,
    missingColumns: config.missingColumns,
  };
}
export function applyCeConfiguration(
  db: ControlDatabase,
  actor: string,
  siteId: string,
  runId: string,
  source: CeConfigurationSource,
  raw: unknown,
) {
  const v = object(raw);
  if (
    typeof v.token !== "string" ||
    !Array.isArray(v.keys) ||
    !v.keys.length ||
    v.keys.length > 1001 + preferenceKeys.length ||
    v.keys.some((k) => typeof k !== "string") ||
    new Set(v.keys).size !== v.keys.length
  )
    throw new HttpError(400, "Select configuration items from a fresh preview");
  const keys = [...(v.keys as string[])].sort();
  return db.sqlite.transaction(() => {
    authority(db, actor, siteId);
    const previous = application(db, siteId, runId);
    if (previous) {
      if (
        !previous.rolled_back_at &&
        previous.preview_token === v.token &&
        previous.selected_keys === canonical(keys)
      )
        return ceConfigurationApplication(db, actor, siteId, runId);
      throw new HttpError(
        409,
        "This CE configuration was already applied; inspect its application record",
      );
    }
    const preview = previewCeConfiguration(db, actor, siteId, runId, source);
    if (v.token !== preview.token)
      throw new HttpError(
        409,
        "Configuration changed since preview; refresh and review again",
      );
    const selected = keys.map((k) => preview.items.find((i) => i.key === k));
    if (selected.some((i) => !i || !["add", "update"].includes(i.state)))
      throw new HttpError(
        409,
        "Selection includes unavailable or unchanged configuration",
      );
    const changes: Change[] = [];
    for (const item of selected as Item[]) {
      let after = item.after,
        targetId: string | undefined;
      if (item.type === "goal") {
        const g = saveGoal(db, actor, siteId, item.after);
        after = g;
        targetId = g.id;
      } else if (item.type === "timezone")
        updateGeneral(db, actor, siteId, { timezone: item.after });
      else savePreferences(db, actor, siteId, { [item.type]: item.after });
      changes.push({
        key: item.key,
        type: item.type,
        label: item.label,
        before: item.before,
        after,
        ...(targetId ? { targetId } : {}),
      });
    }
    db.sqlite
      .query("INSERT INTO ce_config_applications VALUES (?,?,?,?,?,?,?,NULL)")
      .run(
        runId,
        siteId,
        actor,
        preview.token,
        canonical(keys),
        canonical(changes),
        Date.now(),
      );
    return ceConfigurationApplication(db, actor, siteId, runId);
  })();
}
export function rollbackCeConfiguration(
  db: ControlDatabase,
  actor: string,
  siteId: string,
  runId: string,
) {
  return db.sqlite.transaction(() => {
    const state = ceConfigurationApplication(db, actor, siteId, runId);
    if (!state)
      throw new HttpError(404, "CE configuration application not found");
    if (state.state === "rolled-back") return state;
    if (state.conflicts.length)
      throw new HttpError(
        409,
        "Applied settings have changed; restore their applied values before rolling back. No changes were made.",
      );
    for (const c of [...state.changes].reverse()) {
      if (c.type === "goal") deleteGoal(db, actor, siteId, c.targetId!);
      else if (c.type === "timezone")
        updateGeneral(db, actor, siteId, { timezone: c.before });
      else if (preferenceKeys.includes(c.type))
        savePreferences(db, actor, siteId, { [c.type]: c.before });
    }
    db.sqlite
      .query(
        "UPDATE ce_config_applications SET rolled_back_at=? WHERE run_id=? AND site_id=?",
      )
      .run(Date.now(), runId, siteId);
    return ceConfigurationApplication(db, actor, siteId, runId);
  })();
}
