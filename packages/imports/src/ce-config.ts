type PgRule = { fields: string[]; scope: string; required?: string[] };
const siteScope = 't.site_id::text = ANY($1::text[])';
const teams = 'SELECT team_id FROM public.sites WHERE id::text = ANY($1::text[])';
const membership = `SELECT id FROM public.team_memberships WHERE team_id IN (${teams}) AND (role != 'guest' OR id IN (SELECT team_membership_id FROM public.guest_memberships WHERE site_id::text = ANY($1::text[])))`;
const timestamps = ['inserted_at', 'updated_at'];
// Explicit allowlist: never select passwords, salts, OAuth payloads, invitation slugs or API key hashes.
export const ceConfigRules: Record<string, PgRule> = {
  sites: { fields: ['id', 'team_id', 'domain', 'timezone', 'public', 'stats_start_date', 'native_stats_start_at', 'allowed_event_props', 'conversions_enabled', 'props_enabled', 'funnels_enabled', 'legacy_time_on_page_cutoff', 'domain_changed_from', 'domain_changed_at', 'consolidated', 'imported_data', ...timestamps], scope: 't.id::text = ANY($1::text[])', required: ['id', 'team_id', 'domain', 'timezone'] },
  teams: { fields: ['id', 'identifier', 'name', ...timestamps], scope: `t.id IN (${teams})`, required: ['id', 'name'] },
  team_memberships: { fields: ['id', 'team_id', 'user_id', 'role', ...timestamps], scope: `t.id IN (${membership})`, required: ['id', 'team_id', 'user_id', 'role'] },
  guest_memberships: { fields: ['id', 'team_membership_id', 'site_id', 'role', ...timestamps], scope: siteScope, required: ['id', 'team_membership_id', 'site_id', 'role'] },
  users: { fields: ['id', 'email', 'name', ...timestamps], scope: `t.id IN (SELECT user_id FROM public.team_memberships WHERE id IN (${membership}))`, required: ['id', 'email'] },
  goals: { fields: ['id', 'site_id', 'event_name', 'page_path', 'scroll_threshold', 'display_name', 'custom_props', ...timestamps], scope: siteScope, required: ['id', 'site_id', 'event_name', 'page_path'] },
  segments: { fields: ['id', 'site_id', 'owner_id', 'name', 'type', 'segment_data', ...timestamps], scope: siteScope },
  tracker_script_configuration: { fields: ['id', 'site_id', 'installation_type', 'track_404_pages', 'hash_based_routing', 'outbound_links', 'file_downloads', 'revenue_tracking', 'tagged_events', 'form_submissions', 'pageview_props', ...timestamps], scope: siteScope },
  site_imports: { fields: ['id', 'site_id', 'start_date', 'end_date', 'label', 'source', 'status', 'legacy', 'has_scroll_depth', ...timestamps], scope: siteScope, required: ['id', 'site_id', 'source', 'status', 'start_date', 'end_date'] },
  shield_rules_ip: { fields: ['id', 'site_id', 'inet', 'action', 'description', ...timestamps], scope: siteScope },
  shield_rules_country: { fields: ['id', 'site_id', 'country_code', 'action', ...timestamps], scope: siteScope },
  shield_rules_page: { fields: ['id', 'site_id', 'page_path', 'action', ...timestamps], scope: siteScope },
  shield_rules_hostname: { fields: ['id', 'site_id', 'hostname', 'action', ...timestamps], scope: siteScope },
  weekly_reports: { fields: ['id', 'site_id', 'recipients', ...timestamps], scope: siteScope },
  monthly_reports: { fields: ['id', 'site_id', 'recipients', ...timestamps], scope: siteScope },
  team_invitations: { fields: ['id', 'team_id', 'email', 'role', ...timestamps], scope: `t.team_id IN (${teams}) AND (t.role != 'guest' OR t.id IN (SELECT team_invitation_id FROM public.guest_invitations WHERE site_id::text = ANY($1::text[])))` },
  guest_invitations: { fields: ['id', 'site_id', 'team_invitation_id', 'role', ...timestamps], scope: siteScope },
  shared_links: { fields: ['id', 'site_id', 'name', 'segment_id', ...timestamps], scope: siteScope },
  api_keys: { fields: ['id', 'team_id', 'user_id', 'name', 'scopes', ...timestamps], scope: `t.team_id IN (${teams})` },
};
