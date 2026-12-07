import { BlockList, isIP } from "node:net";
import {
  HttpError,
  defaultPreferences,
  trackerFeatures,
  normalizeDomain,
  validTimezone,
  object,
  string,
  type SitePreferences,
  type SiteMember,
  type GoalDefinition,
  validGoal, goalRule,
  validOptionalCurrency,
  validExchangeRates,
} from "@evumi/shared";
import type { ControlDatabase } from "./index";
export function sitePreferences(
  db: ControlDatabase,
  siteId: string,
): SitePreferences {
  const row = db.sqlite
    .query<
      { preferences: string },
      [string]
    >("SELECT preferences FROM site_preferences WHERE site_id=?")
    .get(siteId);
  return {
    ...defaultPreferences(),
    ...(row ? JSON.parse(row.preferences) : {}),
  };
}
function list(raw: unknown, name: string, max = 100) {
  if (
    !Array.isArray(raw) ||
    raw.length > max ||
    raw.some((v) => typeof v !== "string" || v.length > 2000 || !v.trim())
  )
    throw new HttpError(400, `Invalid ${name}`);
  return [...new Set((raw as string[]).map((v) => v.trim()))];
}
function ipBlock(value: string) {
  const [ip, prefix, ...extra] = value.split("/"),
    family = isIP(ip!);
  if (
    !family ||
    extra.length ||
    (prefix !== undefined &&
      (!/^\d+$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))
  )
    throw new HttpError(400, "请输入有效 IP 地址或 CIDR 网段");
  return {
    ip: ip!,
    prefix: prefix === undefined ? undefined : Number(prefix),
    family: family === 4 ? ("ipv4" as const) : ("ipv6" as const),
  };
}
export function savePreferences(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  raw: unknown,
) {
  const site = db.site(userId, siteId);
  db.requireTeamAdmin(userId, site.teamId);
  const next = validatePreferences(sitePreferences(db, siteId), raw);
  db.sqlite
    .query(
      "INSERT INTO site_preferences VALUES (?,?,?) ON CONFLICT(site_id) DO UPDATE SET preferences=excluded.preferences,updated_at=excluded.updated_at",
    )
    .run(siteId, JSON.stringify(next), Date.now());
  db.bumpIngestRevision();
  return next;
}
export function validatePreferences(current: SitePreferences, raw: unknown): SitePreferences {
  const v = object(raw), next = { ...current };
  if (v.allowedHostnames !== undefined) {
    const rules = v.allowedHostnames;
    // Preserve literal characters/case from CE. Normalizing a pattern can widen its matches.
    if (rules !== null && (!Array.isArray(rules) || rules.length > 100 || rules.some(rule =>
      typeof rule !== "string" || !rule.trim() || rule.length > 250 || /[\u0000-\u001f\u007f]/.test(rule))))
      throw new HttpError(400, "主机名允许列表最多 100 条，每条最多 250 个字符，不支持控制字符");
    next.allowedHostnames = rules === null ? null : [...new Set(rules as string[])];
  }
  if (v.visitorIdentity !== undefined) {
    if (v.visitorIdentity !== 'cookieless' && v.visitorIdentity !== 'browser') throw new HttpError(400, 'Invalid visitor identity mode');
    next.visitorIdentity = v.visitorIdentity;
  }
  if (v.allowedDomains !== undefined)
    next.allowedDomains = [...new Set(list(v.allowedDomains, "allowed domains").map(normalizeAllowedDomain))];
  for (const key of ["allowAllDomains", "crossDomain", "clientRevenue", "excludeDatacenters"] as const) {
    if (v[key] === undefined) continue;
    if (typeof v[key] !== "boolean") throw new HttpError(400, `Invalid ${key}`);
    next[key] = v[key];
  }
  if (!next.allowAllDomains && !next.allowedDomains.length)
    throw new HttpError(400, "请至少添加一个允许采集的域名");
  for (const key of [
    "trackerFeatures",
    "hiddenProperties",
    "blockedIPs",
    "blockedCountries",
    "blockedPages",
    "blockedHostnames",
  ] as const)
    if (v[key] !== undefined) next[key] = list(v[key], key);
  if (
    next.trackerFeatures.some((x) => !trackerFeatures.some((f) => f.id === x))
  )
    throw new HttpError(400, "Invalid tracker feature");
  next.blockedIPs.forEach(ipBlock);
  next.blockedCountries = next.blockedCountries.map(code => code.toUpperCase());
  if (next.blockedCountries.some(code => !/^[A-Z]{2}$/.test(code) || ['ZZ', 'XX'].includes(code)))
    throw new HttpError(400, '请输入两位国家代码，例如 CN、US、DE');
  if (next.blockedPages.some((v) => !v.startsWith("/") || v.length > 500))
    throw new HttpError(400, "页面路径必须以 / 开头，支持 * 通配符");
  if (
    next.blockedHostnames.some((v) => !/^(\*\.)?[a-z\d.-]+(?::\d+)?$/i.test(v))
  )
    throw new HttpError(400, "请输入主机名，例如 staging.example.com");
  if (v.collectionEnabled !== undefined) {
    if (typeof v.collectionEnabled !== "boolean")
      throw new HttpError(400, "Invalid collection state");
    next.collectionEnabled = v.collectionEnabled;
  }
  if (v.reportingCurrency !== undefined) {
    const reportingCurrency = validOptionalCurrency(
      v.reportingCurrency,
      "reporting currency",
    );
    if (reportingCurrency === undefined) {
      delete next.reportingCurrency;
      if (v.exchangeRates === undefined) delete next.exchangeRates;
    } else {
      next.reportingCurrency = reportingCurrency;
      if (v.exchangeRates === undefined && next.exchangeRates) {
        const remaining = Object.fromEntries(
          Object.entries(next.exchangeRates).filter(
            ([code]) => code !== reportingCurrency,
          ),
        );
        if (Object.keys(remaining).length) next.exchangeRates = remaining;
        else delete next.exchangeRates;
      }
    }
  }
  if (v.exchangeRates !== undefined) {
    if (v.exchangeRates === null) {
      delete next.exchangeRates;
    } else {
      const rates = validExchangeRates(v.exchangeRates, next.reportingCurrency);
      if (Object.keys(rates).length) {
        if (!next.reportingCurrency)
          throw new HttpError(
            400,
            "Configure a reporting currency before setting exchange rates",
          );
        next.exchangeRates = rates;
      } else {
        delete next.exchangeRates;
      }
    }
  }
  return next;
}

/** Hosts only: paths, credentials, ports and arbitrary wildcard patterns are not policies. */
export function normalizeAllowedDomain(value: string) {
  let host = value.trim().toLowerCase();
  if (/^https?:\/\//.test(host)) {
    let url: URL;
    try { url = new URL(host); } catch { throw new HttpError(400, "请输入有效域名"); }
    if (url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/")
      throw new HttpError(400, "请输入域名，不含路径、端口或登录信息");
    host = url.hostname;
  }
  const wildcard = host.startsWith("*.");
  host = wildcard ? host.slice(2) : host;
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(host))
    throw new HttpError(400, "请输入有效域名，例如 example.com 或 *.example.com");
  return (wildcard ? "*." : "") + normalizeDomain(host);
}
export function allowsHostname(prefs: SitePreferences, hostname: string) {
  const host = normalizeDomain(hostname);
  return prefs.allowAllDomains || prefs.allowedDomains.some((domain) =>
    domain.startsWith("*.") ? host.endsWith(domain.slice(1)) : host === domain,
  );
}
export function allowsCollection(prefs: SitePreferences, hostname: string, origin: string | null) {
  if (!allowsHostname(prefs, hostname)) return false;
  // Native/Electron clients have an opaque Origin; their configured tracking host still applies.
  if (!origin || origin === "null") return true;
  try {
    const url = new URL(origin);
    return ["http:", "https:"].includes(url.protocol) && url.origin === origin && allowsHostname(prefs, url.hostname);
  } catch { return false; }
}
const globRegex = (pattern: string) =>
  new RegExp(
    "^" +
      pattern
        .split("*")
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );
function matchesHostnameParts(parts: readonly string[], hostname: string) {
  if (parts.length === 1) return hostname === parts[0];
  const first = parts[0]!, last = parts.at(-1)!;
  if (!hostname.startsWith(first) || !hostname.endsWith(last)) return false;
  let position = first.length;
  const end = hostname.length - last.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i]!;
    const found = hostname.indexOf(part, position);
    if (found < 0 || found + part.length > end) return false;
    position = found + part.length;
  }
  return position <= end;
}
/** CE treats both * and ** as any substring. Avoid backtracking regexes on intake. */
export function matchesHostnameRule(pattern: string, hostname: string) {
  return matchesHostnameParts(pattern.split(/\*+/), hostname);
}
export type CompiledExclusions = {
  collectionEnabled: boolean;
  allowedHostnameParts: string[][] | null;
  blockedCountries: Set<string>;
  blockedPages: RegExp[];
  blockedHostnames: RegExp[];
  blockedIPs: BlockList | null;
};
export function compileExclusions(prefs: SitePreferences): CompiledExclusions {
  let blockedIPs: BlockList | null = null;
  if (prefs.blockedIPs.length) {
    blockedIPs = new BlockList();
    for (const value of prefs.blockedIPs) {
      const p = ipBlock(value);
      if (p.prefix === undefined) blockedIPs.addAddress(p.ip, p.family);
      else blockedIPs.addSubnet(p.ip, p.prefix, p.family);
    }
  }
  return {
    collectionEnabled: prefs.collectionEnabled,
    allowedHostnameParts:
      prefs.allowedHostnames === null
        ? null
        : prefs.allowedHostnames.map((pattern) => pattern.split(/\*+/)),
    blockedCountries: new Set(prefs.blockedCountries),
    blockedPages: prefs.blockedPages.map(globRegex),
    blockedHostnames: prefs.blockedHostnames.map((p) => globRegex(p.toLowerCase())),
    blockedIPs,
  };
}
const compiledExclusionsCache = new WeakMap<SitePreferences, CompiledExclusions>();
export function matchesExclusions(
  compiled: CompiledExclusions,
  input: { pathname: string; hostname: string; country?: string },
  ip: string,
) {
  if (
    !compiled.collectionEnabled ||
    (compiled.allowedHostnameParts !== null &&
      !compiled.allowedHostnameParts.some((parts) =>
        matchesHostnameParts(parts, input.hostname),
      )) ||
    (!!input.country && compiled.blockedCountries.has(input.country)) ||
    compiled.blockedPages.some((re) => re.test(input.pathname)) ||
    (compiled.blockedHostnames.length > 0 &&
      compiled.blockedHostnames.some((re) =>
        re.test(input.hostname.toLowerCase()),
      ))
  )
    return true;
  if (!compiled.blockedIPs) return false;
  const family = isIP(ip);
  if (!family) return false;
  return compiled.blockedIPs.check(ip, family === 4 ? "ipv4" : "ipv6");
}
export function excludes(
  prefs: SitePreferences,
  input: { pathname: string; hostname: string; country?: string },
  ip: string,
) {
  let compiled = compiledExclusionsCache.get(prefs);
  if (!compiled) {
    compiled = compileExclusions(prefs);
    compiledExclusionsCache.set(prefs, compiled);
  }
  return matchesExclusions(compiled, input, ip);
}
export function updateGeneral(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  raw: unknown,
) {
  const site = db.site(userId, siteId);
  db.requireTeamAdmin(userId, site.teamId);
  const input = object(raw);
  const name = input.name === undefined ? (site.name ?? "") : string(input.name, "name", 100).trim();
  const domain =
      input.domain === undefined
        ? site.domain
        : normalizeDomain(string(input.domain, "domain", 253)),
    timezone =
      input.timezone === undefined
        ? site.timezone
        : validTimezone(input.timezone);
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d+)?$/.test(
      domain,
    )
  )
    throw new HttpError(400, "请输入有效的网站域名");
  const updated = db.sqlite.transaction(() => {
    const existing = db.resolveDomain(domain);
    if (existing && existing.id !== siteId)
      throw new HttpError(409, "该域名已属于其他站点");
    db.sqlite
      .query("INSERT OR IGNORE INTO site_domains VALUES (?,?)")
      .run(domain, siteId);
    db.sqlite
      .query("UPDATE sites SET domain=?,timezone=?,name=? WHERE id=?")
      .run(domain, timezone, name, siteId);
    return { ...site, domain, timezone, name };
  })();
  db.bumpIngestRevision();
  return updated;
}
export function saveGoal(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  raw: unknown,
  id?: string,
): GoalDefinition {
  db.site(userId, siteId, true);
  const goal: GoalDefinition = { ...validGoal(raw), id:id || crypto.randomUUID() };
  const rule = JSON.stringify(goalRule(goal));
  if (!id && (db.sqlite.query('SELECT count(*) n FROM goals WHERE site_id=?').get(siteId) as {n:number}).n >= 1000) throw new HttpError(422, '最多配置 1000 个目标');
  if (
    id &&
    !db.sqlite
      .query("SELECT 1 FROM goals WHERE site_id=? AND id=?")
      .get(siteId, id)
  )
    throw new HttpError(404, "Goal not found");
  if (
    db.sqlite
      .query(
        "SELECT 1 FROM goals WHERE site_id=? AND kind=? AND value=? AND rule=? AND id!=?",
      )
      .get(siteId, goal.kind, goal.value, rule, goal.id)
  )
    throw new HttpError(409, "已存在使用此规则的目标");
  if (id)
    db.sqlite
      .query("UPDATE goals SET name=?,kind=?,value=?,rule=? WHERE site_id=? AND id=?")
      .run(goal.name, goal.kind, goal.value, rule, siteId, id);
  else
    db.sqlite
      .query("INSERT INTO goals VALUES (?,?,?,?,?,?,?)")
      .run(goal.id, siteId, goal.name, goal.kind, goal.value, Date.now(), rule);
  return goal;
}
export function deleteGoal(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  id: string,
) {
  db.site(userId, siteId, true);
  if (
    !db.sqlite
      .query("DELETE FROM goals WHERE site_id=? AND id=?")
      .run(siteId, id).changes
  )
    throw new HttpError(404, "Goal not found");
  return { deleted: true };
}
export function siteMembers(
  db: ControlDatabase,
  userId: string,
  siteId: string,
): SiteMember[] {
  const site = db.site(userId, siteId);
  return db.sqlite
    .query<
      SiteMember,
      [string, string]
    >(`SELECT u.id,u.name,u.email,CASE WHEN m.role='guest' THEN g.role ELSE m.role END role,CASE WHEN m.role='guest' THEN 'site' ELSE 'team' END scope FROM user u JOIN memberships m ON m.user_id=u.id LEFT JOIN site_grants g ON g.user_id=u.id AND g.site_id=? WHERE m.team_id=? AND (m.role!='guest' OR g.role IS NOT NULL) ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.name`)
    .all(siteId, site.teamId);
}
export function saveSiteMember(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  raw: unknown,
) {
  const site = db.site(userId, siteId);
  db.requireTeamAdmin(userId, site.teamId);
  const v = object(raw),
    email = string(v.email, "email", 320).toLowerCase();
  if (!["editor", "viewer"].includes(String(v.role)))
    throw new HttpError(400, "Invalid site role");
  const target = db.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM user WHERE lower(email)=?")
    .get(email);
  if (!target) throw new HttpError(404, "该邮箱尚未注册，请先在本实例创建账户");
  db.sqlite.transaction(() => {
    const membership = db.sqlite
      .query<
        { role: string },
        [string, string]
      >("SELECT role FROM memberships WHERE team_id=? AND user_id=?")
      .get(site.teamId, target.id);
    if (membership && membership.role !== "guest")
      throw new HttpError(409, "该用户已有团队权限，请在团队设置中管理");
    db.sqlite
      .query("INSERT OR IGNORE INTO memberships(team_id,user_id,role) VALUES (?,?,'guest')")
      .run(site.teamId, target.id);
    db.sqlite
      .query(
        "INSERT INTO site_grants VALUES (?,?,?) ON CONFLICT(site_id,user_id) DO UPDATE SET role=excluded.role",
      )
      .run(siteId, target.id, String(v.role));
  })();
  return siteMembers(db, userId, siteId);
}
export function removeSiteMember(
  db: ControlDatabase,
  userId: string,
  siteId: string,
  targetId: string,
) {
  const site = db.site(userId, siteId);
  db.requireTeamAdmin(userId, site.teamId);
  db.sqlite.transaction(() => {
    db.sqlite
      .query("DELETE FROM site_grants WHERE site_id=? AND user_id=?")
      .run(siteId, targetId);
    db.sqlite
      .query(
        "DELETE FROM memberships WHERE team_id=? AND user_id=? AND role='guest' AND NOT EXISTS(SELECT 1 FROM site_grants g JOIN sites s ON s.id=g.site_id WHERE g.user_id=? AND s.team_id=?)",
      )
      .run(site.teamId, targetId, targetId, site.teamId);
  })();
  return { removed: true };
}

export function siteGoals(db:ControlDatabase,siteId:string):GoalDefinition[] {
  return db.sqlite.query<{id:string;name:string;kind:'page'|'event';value:string;rule:string},[string]>('SELECT id,name,kind,value,rule FROM goals WHERE site_id=? ORDER BY created_at,id').all(siteId).map(({rule,...g})=>({...g,...JSON.parse(rule)}));
}

/** Explicitly configured properties and observed keys use one list throughout the UI and public API. */
export function propertyKeys(db:ControlDatabase,siteId:string,observed:string[],includeHidden=false):string[] {
  const registered=db.sqlite.query<{property:string},[string]>('SELECT property FROM site_custom_properties WHERE site_id=?').all(siteId).map(r=>r.property);
  const hidden=sitePreferences(db,siteId).hiddenProperties;
  return [...new Set([...observed,...registered])].filter(k=>includeHidden||!hidden.includes(k)).sort();
}
export function configureProperty(db:ControlDatabase,userId:string,siteId:string,raw:unknown,enabled:boolean){
  const property=string(raw,'property',300),site=db.site(userId,siteId);
  db.requireTeamAdmin(userId,site.teamId);
  return db.sqlite.transaction(()=>{
    const prefs=sitePreferences(db,siteId);
    if(enabled){
      const count=db.sqlite.query<{n:number},[string]>('SELECT count(*) n FROM site_custom_properties WHERE site_id=?').get(siteId)!.n;
      const exists=db.sqlite.query('SELECT 1 FROM site_custom_properties WHERE site_id=? AND property=?').get(siteId,property);
      if(!exists&&count>=100)throw new HttpError(400,'Cannot configure more than 100 custom properties');
      db.sqlite.query('INSERT OR IGNORE INTO site_custom_properties VALUES (?,?)').run(siteId,property);
    }
    const hidden=enabled?prefs.hiddenProperties.filter(k=>k!==property):[...new Set([...prefs.hiddenProperties,property])];
    savePreferences(db,userId,siteId,{hiddenProperties:hidden});
    // Keep disabled names in the registry so the web settings can re-enable them even before an event arrives.
    return enabled?{created:true}:{deleted:true};
  })();
}
