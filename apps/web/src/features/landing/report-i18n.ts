import type { Locale } from "@evumi/i18n";
import * as m from "@evumi/i18n/messages";

// Keep the source phrases in the locale catalog, alongside their translations.
const reportMessages = [
  m.report_announcement_new,
  m.report_announcement_ga4_import,
  m.report_main_navigation,
  m.report_product,
  m.report_self_hosting,
  m.report_docs,
  m.report_explore_sites,
  m.report_view_demo,
  m.report_start_free,
  m.report_compatibility_note,
  m.report_hero_understand,
  m.report_visitor,
  m.report_hero_without_chasing,
  m.report_hero_description,
  m.report_connect_ai_client,
  m.report_example_queries,
  m.report_realtime,
  m.report_sources,
  m.report_pages,
  m.report_funnels,
  m.report_map,
  m.report_run_query,
  m.report_sources_title_start,
  m.report_sources_title_end,
  m.report_sources_description,
  m.report_recognized_sources,
  m.report_ai_title_start,
  m.report_ai_title_end,
  m.report_ai_description,
  m.report_integration_methods,
  m.report_realtime_visitors,
  m.report_realtime_description,
  m.report_current_visitors,
  m.report_latest_events,
  m.report_choose_timezone,
  m.report_realtime_animation,
  m.report_sources_channels,
  m.report_sources_channels_description,
  m.report_channels,
  m.report_campaigns,
  m.report_sources_animation,
  m.report_goals_funnels,
  m.report_goals_funnels_description,
  m.report_conversion_goals,
  m.report_custom_events,
  m.report_properties,
  m.report_funnels_animation,
  m.report_maps_devices,
  m.report_maps_devices_description,
  m.report_geographic_levels,
  m.report_browsers,
  m.report_operating_systems,
  m.report_map_animation,
  m.report_more_reports,
  m.report_entry_pages,
  m.report_exit_pages,
  m.report_bounce_rate,
  m.report_visit_duration,
  m.report_pages_per_visit,
  m.report_ga4_import,
  m.report_team_notifications,
  m.report_csv_export,
  m.report_durability_title_start,
  m.report_durability_title_end,
  m.report_durability_description,
  m.report_script_line,
  m.report_script_setup,
  m.report_browser_sends_event,
  m.report_database_busy,
  m.report_event_queued,
  m.report_event_acknowledged,
  m.report_event_written,
  m.report_event_available,
  m.report_example_timeline,
  m.report_separate_data,
  m.report_separate_data_description,
  m.report_durable_queue,
  m.report_durable_queue_description,
  m.report_google_read_only,
  m.report_google_read_only_description,
  m.report_api_title_start,
  m.report_api_title_end,
  m.report_api_description,
  m.report_api_capabilities,
  m.report_language,
  m.report_copy,
  m.report_decisions_title_start,
  m.report_decisions_title_end,
  m.report_decisions_description,
  m.report_pricing_changes,
  m.report_pricing_changes_description,
  m.report_acquisition_content,
  m.report_acquisition_content_description,
  m.report_ai_search_traffic,
  m.report_ai_search_traffic_description,
  m.report_traffic_alerts,
  m.report_traffic_alerts_description,
  m.report_ownership_title_start,
  m.report_ownership_title_end,
  m.report_deployment_docs,
  m.report_self_host_command,
  m.report_self_host_command_description,
  m.report_deployment_guide,
  m.report_private_backups,
  m.report_private_backups_description,
  m.report_backup_guide,
  m.report_scoped_access,
  m.report_scoped_access_description,
  m.report_permissions_guide,
  m.report_start_here,
  m.report_guides_description,
  m.report_getting_started,
  m.report_first_request,
  m.report_first_request_description,
  m.report_integrations,
  m.report_mcp_guide,
  m.report_mcp_guide_description,
  m.report_operations,
  m.report_deploy_instance_guide,
  m.report_deploy_instance_guide_description,
  m.report_closing_title_start,
  m.report_closing_title_end,
  m.report_closing_description,
  m.report_demo_first,
  m.report_demo_description,
  m.report_open_demo,
  m.report_read_docs_arrow,
  m.report_footer_description,
  m.report_footer_ownership,
  m.report_built_for_builders,
  m.report_self_hosted,
  m.report_your_data,
  m.report_footer_navigation,
  m.report_product_demo,
  m.report_developers,
  m.report_developer_docs,
  m.report_quickstart,
  m.report_integrations_sdk,
  m.report_changelog,
  m.report_resources,
  m.report_self_hosting_guide,
  m.report_google_integrations,
  m.report_geographic_data_guide,
  m.report_browser_detection,
  m.report_auth_permissions,
  m.report_report_issue,
  m.report_log_in,
  m.report_privacy_policy,
  m.report_terms_service,
  m.report_legal,
  m.report_connect_ai_tools,
  m.report_direct,
  m.report_sample_pricing,
  m.report_sample_signups,
  m.report_sample_projects,
  m.report_sample_purchases,
  m.report_query_realtime,
  m.report_current_visitor_suffix,
  m.report_query_chatgpt,
  m.report_visitors_suffix,
  m.report_query_popular_page,
  m.report_sample_page_visitors,
  m.report_sample_rank,
  m.report_query_conversion,
  m.report_sample_funnel_visitors,
  m.report_query_top_city,
  m.report_shanghai,
  m.report_sample_timezone,
  m.report_wechat,
  m.report_baidu_initial,
  m.report_wechat_initial,
  m.report_coding_assistant,
  m.report_integration_prompt_start,
  m.report_integration_prompt_end,
  m.report_first_oauth,
  m.report_add_tracker,
  m.report_add_tracker_description,
  m.report_record_conversion,
  m.report_signup,
  m.report_welcome,
  m.report_query_analytics,
  m.report_query_analytics_description,
  m.report_query_realtime_description,
  m.report_manage_sites_goals,
  m.report_manage_sites_goals_description,
  m.report_goal_idempotency,
  m.report_mcp_access_description,
  m.report_mcp_question,
  m.report_deploy_instance,
  m.report_deploy_instance_description,
  m.report_add_deployment_keys,
  m.report_instance_running,
  m.report_copied,
  m.report_selected,
] as const;

const phrases = reportMessages
  .map((message) => ({ source: message({}, { locale: "zh-CN" }), message }))
  .sort((a, b) => b.source.length - a.source.length);

// A single replacement pass prevents short phrases from replacing pieces of
// longer phrases, or translating newly inserted English a second time.
const phrasePattern = new RegExp(
  phrases.map(({ source }) => source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
  "g",
);

function escapeReplacement(text: string): string {
  return text.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}

export function createReportTranslator(locale: Locale): (text: string, escapeHtml?: boolean) => string {
  if (locale === "zh-CN") return (text) => text;

  const translations = new Map<string, string>(
    phrases.map(({ source, message }) => [source, message({}, { locale }) || source]),
  );

  return (text, escapeHtml = false) => text.replace(phrasePattern, (source) => {
    const translation = translations.get(source);
    if (!translation) return source;
    return escapeHtml ? escapeReplacement(translation) : translation;
  });
}

export function reportTitle(locale: Locale): string {
  const beginning = m.report_hero_understand({}, { locale });
  const visitor = m.report_visitor({}, { locale });
  const ending = m.report_hero_without_chasing({}, { locale });
  return `Evumi — ${beginning}${visitor}${locale === "zh-CN" ? "，" : " "}${ending}`;
}

export function reportDescription(locale: Locale): string {
  return m.report_hero_description({}, { locale });
}
