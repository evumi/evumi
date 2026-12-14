import { breakdownCardPaths } from "./report-cards";
import { dimensions } from "./reports";
import { WEB_VITALS_EVENT_NAME, WEB_VITALS_MIN_SAMPLES, webVitalCardPaths, webVitalNames, webVitalSorts } from "./web-vitals";
import { ERROR_EVENT_NAME, errorIssueOrigins, errorSorts } from "./errors";

export const dashboardReportEndpoints: readonly (readonly [string, string])[] = [
  ["/reports/overview", "Overview metrics and trend"],
  ["/reports/metrics", "Overview metric totals"],
  ["/reports/current-visitors", "Current visitors"],
  ...Object.entries(breakdownCardPaths).map(([dimension, path]) => [path, `${dimension.replaceAll("_", " ")} ranking`] as const),
  ["/reports/goals", "Goal conversions"],
  ["/reports/properties", "Available property keys"],
  ["/reports/property-values", "Values of one property"],
  ["/reports/funnel", "One funnel calculation"],
  ["/reports/explore", "One journey expansion"],
  ["/reports/retention", "Cohort retention matrix"],
  ["/reports/web-vitals", "Web Vitals p75, ratings and trend"],
  ...Object.entries(webVitalCardPaths).map(([dimension, path]) => [path, `Web Vitals ${dimension} ranking`] as const),
  ["/reports/errors", "JavaScript error issues"],
  ["/reports/errors/issue", "One JavaScript error issue"],
  ["/reports/bots", "Retained bot traffic"],
  ["/reports/bots/crawls", "AI crawler requests from the server-side log"],
  ["/reports/pages/details", "Page details"],
  ["/reports/events/details", "Event details"],
  ["/reports/sessions/details", "Session details"],
  ["/reports/realtime/activity", "Realtime activity"],
  ["/reports/sessions/timeline", "One session timeline"],
  ["/seo/overview", "Search Console metrics and trend"],
  ["/seo/queries", "Search Console queries"],
  ["/seo/pages", "Search Console pages"],
  ["/seo/countries", "Search Console countries"],
  ["/seo/devices", "Search Console devices"],
  ["/seo/search-appearance", "Search Console search appearance"],
];

export function addDashboardSpecification<T extends { info: { description: string }; paths: Record<string, any>; components: { securitySchemes: Record<string, any>; schemas: Record<string, any> } }>(spec: T): T {
  const dimension = { anyOf: [{ enum: [...dimensions, "goal", "segment"] }, { type: "string", pattern: "^prop:.+", maxLength: 205 }] };
  const reportFilters = { type: "array", maxItems: 12, description: "AND filters; values within one filter are alternatives. Goals use saved IDs with operator is. Country codes use ISO alpha-2. A segment filter (operator is, exactly one saved segment ID) is replaced by that segment's stored filters after site authorization; the expanded list must still have at most 12 filters. Unknown, deleted or invisible segments return 404; public readers cannot apply segments.", items: {
    type: "object", required: ["dimension", "operator", "values"], properties: {
      dimension, operator: { enum: ["is", "is_not", "contains", "does_not_contain", "is_set", "is_not_set"] },
      values: { type: "array", maxItems: 20, items: { type: "string", maxLength: 2000 } },
    }, additionalProperties: false,
  } };
  const scope = {
    start: { type: "integer", minimum: 0, description: "Inclusive UTC epoch milliseconds. Derive calendar boundaries using the site's timezone." },
    end: { type: "integer", minimum: 1, description: "Exclusive UTC epoch milliseconds, later than start. Dashboard ranges support at most 100 years." },
    interval: { enum: ["minute", "hour", "day", "month"], description: "At most 5000 buckets. Compatible daily imports can coarsen the overview series to day." },
    includeImported: { type: "boolean", default: true, description: "Include compatible imported aggregates where supported. Details and journeys require raw events; current visitors and realtime UI exclude imports." },
    filters: reportFilters,
  };
  const paging = {
    limit: { type: "integer", minimum: 1, maximum: 100, default: 9 },
    offset: { type: "integer", minimum: 0, maximum: 100000, default: 0 },
    search: { type: "string", maxLength: 2000, default: "" },
    sort: { enum: ["name", "visitors", "bounceRate", "visitDuration"], default: "visitors" },
    direction: { enum: ["asc", "desc"], default: "desc" },
  };
  const objectSchema = (properties: Record<string, unknown>, required = ["start", "end"]) => ({ type: "object", required, properties, additionalProperties: false });
  const seoProperties = {
    startDate: { type: "string", format: "date", description: "Inclusive America/Los_Angeles calendar date." },
    endDate: { type: "string", format: "date", description: "Inclusive calendar date, at most 500 days after startDate." },
    type: { enum: ["web", "image", "video", "news", "discover", "googleNews"], default: "web" },
    filters: { type: "array", maxItems: 12, description: "AND filters. SEO countries use ISO alpha-3, devices use DESKTOP/MOBILE/TABLET.", items: objectSchema({
      dimension: { enum: ["query", "page", "country", "device", "searchAppearance"] },
      operator: { enum: ["equals", "notEquals", "contains", "notContains", "includingRegex", "excludingRegex"] },
      expression: { type: "string", minLength: 1, maxLength: 2000 },
    }, ["dimension", "operator", "expression"]) },
  };
  const requestSchemas = new Map<string, string>();
  for (const [suffix, summary] of dashboardReportEndpoints) {
    const path = "/api/sites/{id}" + suffix;
    let schema = objectSchema(scope), description = "Returns only this card's data. The URL fixes the resource; report, dimension and kind selectors cannot change it. Site access and public-section restrictions are checked before querying. Team, site and timezone come from the authorized site, never the request body.";
    if (Object.values(breakdownCardPaths).includes(suffix as typeof breakdownCardPaths[keyof typeof breakdownCardPaths]) || suffix === "/reports/property-values") {
      schema = objectSchema({ ...scope, ...paging,
        ...(suffix === "/reports/countries" ? { limit: { ...paging.limit, maximum: 250 } } : {}),
        ...(["/reports/events", "/reports/property-values"].includes(suffix) ? { sort: { enum: ["name", "visitors"], default: "visitors" } } : {}),
        ...(suffix === "/reports/property-values" ? { property: { type: "string", minLength: 1, maxLength: 200, description: "Literal property key without prop: prefix. Whitespace is significant." } } : {}),
      }, suffix === "/reports/property-values" ? ["start", "end", "property"] : ["start", "end"]);
    }
    if (suffix.endsWith("/details") || suffix === "/reports/realtime/activity") {
      const session = suffix.includes("/sessions/") || suffix.includes("/realtime/");
      schema = objectSchema({ ...scope, ...paging, limit: { ...paging.limit, default: 25 }, search: { ...paging.search, maxLength: 500 },
        sort: { enum: session ? ["startedAt", "duration", "events", "pageviews"] : ["name", "visitors", "visits", "events", "pageviews", "bounceRate", "duration"], default: session ? "startedAt" : suffix.includes("/pages/") ? "pageviews" : "events" },
      });
    }
    if (suffix === "/reports/current-visitors") {
      schema = objectSchema({ filters: reportFilters }, []);
      description += " Counts distinct native visitors over the five minutes before the server's current time, without loading daily totals or chart data. Client time ranges are ignored.";
    }
    if (suffix === "/reports/metrics") description += " Returns visitors, visits, pageviews, events, bounceRate and visitDuration with history coverage and rawOnly. Use for metric comparisons without calculating a time series, firstEvent or watermark. Imported-data and unavailable-metric semantics match the overview card.";
    if (suffix === "/reports/sessions/timeline") schema = objectSchema({ ...scope, sessionId: { type: "string", minLength: 1, maxLength: 200 } }, ["start", "end", "sessionId"]);
    if (suffix === "/reports/explore") schema = objectSchema({ ...scope, journey: objectSchema({
      direction: { enum: ["forward", "backward"] }, path: { type: "array", maxItems: 7, items: objectSchema({ kind: { enum: ["page", "event"] }, value: { type: "string", minLength: 1, maxLength: 2000 } }, ["kind", "value"]) },
    }, ["direction", "path"]) }, ["start", "end", "journey"]);
    if (suffix === "/reports/retention") schema = objectSchema({
      ...scope,
      interval: { enum: ["day", "week", "month"], default: "day" },
      maxBuckets: { type: "integer", minimum: 1, maximum: 30 },
      cohortEvent: { type: "object", description: "Initial cohort event spec ({ kind: 'any' | 'pageview' | 'event' | 'goal', ... })." },
      returnEvent: { type: "object", description: "Return event spec ({ kind: 'any' | 'pageview' | 'event' | 'goal', ... })." },
    });
    if (suffix.startsWith("/reports/web-vitals")) {
      const ranking = suffix !== "/reports/web-vitals";
      schema = objectSchema({ start: scope.start, end: scope.end, filters: reportFilters, ...(ranking ? {
        metric: { enum: [...webVitalNames], default: "LCP" },
        sort: { enum: [...webVitalSorts], default: "p75", description: "Rows below minSamples have no p75 and are listed last in both directions." },
        direction: paging.direction, limit: { ...paging.limit, default: 25 }, offset: paging.offset, search: paging.search,
      } : { interval: { ...scope.interval, description: "Optional. Adds a p75 series with the overview's bucket keys; omit it when only totals are needed." } }) });
      if (ranking) {
        // The four rankings share one request body, named for what it is.
        spec.components.schemas.DashboardWebVitalsRankingRequest = schema;
        requestSchemas.set(JSON.stringify(schema), "DashboardWebVitalsRankingRequest");
      }
      description += ` Field data from the tracker's "${WEB_VITALS_EVENT_NAME}" events: collected native events only, imported history has none. Values are milliseconds, CLS is unitless. p75 is the 75th percentile at three significant digits, rounded up. It and rating are null when fewer than minSamples (${WEB_VITALS_MIN_SAMPLES}) valid samples exist; samples and the good, needsImprovement and poor counts are always returned. Public sites must enable the vitals section${ranking ? ", and the ranked dimension must be public" : ""}.`;
    }
    if (suffix === "/reports/errors" || suffix === "/reports/errors/issue") {
      const issue = suffix === "/reports/errors/issue";
      schema = objectSchema(issue ? { start: scope.start, end: scope.end, filters: reportFilters, fingerprint: { type: "string", pattern: "^[0-9a-f]{16}$", description: "An issue fingerprint from /reports/errors." } } : {
        start: scope.start, end: scope.end, filters: reportFilters,
        sort: { enum: [...errorSorts], default: "occurrences" }, direction: paging.direction, limit: { ...paging.limit, default: 25 }, offset: paging.offset,
        search: { ...paging.search, maxLength: 200, description: "Case-insensitive text in the latest message or type." },
        release: { type: "string", maxLength: 400, default: "", description: "Only errors of this release; empty for all." },
        origin: { enum: ["", ...errorIssueOrigins], default: "", description: "Only errors from this script origin class; empty for all." },
      }, issue ? ["start", "end", "fingerprint"] : ["start", "end"]);
      description += ` JavaScript errors from the tracker's "${ERROR_EVENT_NAME}" events: collected native events only, imported history has none. ${issue ? "Returns the issue summary (including optional latest source, pathname and top culprit frame), the top stack frames of the latest occurrence, breakdowns by page, browser, OS, device and release, the latest occurrences (with sessionId and per-occurrence frames when reported) and the trend." : "Issues are grouped by the tracker's fingerprint and include optional latest source, pathname and top culprit frame. First and last seen are within the selected range. Browser-extension and cross-origin \"Script error.\" noise is counted in summary.noise and never listed. Trends are 24 equal slices of the range."} Not available on public share pages, whatever sections are public.`;
    }
    if (suffix === "/reports/funnel") {
      schema = objectSchema({ ...scope, funnelId: { type: "string", description: "Public viewers must choose a saved funnel ID." }, definition: { type: "object", description: "Members supply a validated 2–8-step funnel definition. Public viewers cannot execute a supplied definition; the saved definition is used." } });
    }
    if (suffix === "/reports/bots/crawls") schema = objectSchema({ start: scope.start, end: scope.end });
    else if (suffix === "/reports/bots") schema = objectSchema({ start: scope.start, end: scope.end, limit: { ...paging.limit, default: 25 }, offset: paging.offset, search: { ...paging.search, maxLength: 200 } });
    if (suffix.startsWith("/seo/")) {
      schema = objectSchema({ ...seoProperties, ...(suffix === "/seo/overview" ? {} : {
        limit: { ...paging.limit, default: 50 }, offset: { ...paging.offset, maximum: 25000 }, search: { ...paging.search, maxLength: 300 },
      }) }, ["startDate", "endDate"]);
      description += " Requires a connected Search Console property. Google data may be delayed or incomplete; unavailable data is not zero. The authorized site's hostname restriction is always retained.";
    }
    const signature = JSON.stringify(schema);
    let schemaName = requestSchemas.get(signature);
    if (!schemaName) {
      schemaName = suffix === "/reports/overview" ? "DashboardReportScope"
        : suffix === "/reports/sources" ? "DashboardRankingRequest"
        : "Dashboard" + suffix.split("/").filter(Boolean).flatMap(part => part.split("-")).map(part => part[0]!.toUpperCase() + part.slice(1)).join("") + "Request";
      spec.components.schemas[schemaName] = schema;
      requestSchemas.set(signature, schemaName);
    }
    spec.paths[path] = { post: {
      operationId: "post" + path.replace(/[^a-zA-Z0-9]+/g, "_"), tags: [suffix.startsWith("/seo/") ? "Dashboard SEO" : "Dashboard reports"], summary, description,
      security: [{ dashboardSession: [] }, {}],
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" }, description: "Internal site ID, not its domain. Read it from the authorized dashboard site response." }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/" + schemaName } } } },
      responses: { "200": { description: "This card's result only. Empty results, unavailable metrics and history coverage remain explicit." }, "400": { description: "Invalid range, filters, pagination, sorting or JSON" }, "401": { description: "A dashboard session is required for this private site" }, "403": { description: "Section, filter or search is not public or not permitted" }, "404": { description: "Site or resource is outside authorized scope" }, "422": { description: "Too many time buckets or an unsupported query" }, "503": { description: "Analytics service temporarily unavailable" } },
    } };
  }
  const segmentPath = "/api/sites/{id}/segments", siteParameter = { in: "path", name: "id", required: true, schema: { type: "string" }, description: "Internal site ID, not its domain." };
  const storedFilters = { ...reportFilters, minItems: 1, description: "One to 12 report filters. Segment filters cannot be nested in a segment." };
  spec.components.schemas.SavedSegment = { type: "object", required: ["id", "siteId", "name", "type", "filters", "createdBy", "createdByName", "createdAt", "updatedAt", "canEdit"], properties: {
    id: { type: "string" }, siteId: { type: "string" }, name: { type: "string", minLength: 1, maxLength: 100 },
    type: { enum: ["personal", "site"], description: "personal: visible and editable only by its creator. site: visible to everyone who can view the dashboard; managed by team owners, admins, editors and site editors." },
    filters: storedFilters, createdBy: { type: ["string", "null"] }, createdByName: { type: ["string", "null"] },
    createdAt: { type: "integer" }, updatedAt: { type: "integer" }, canEdit: { type: "boolean", description: "Whether the current member may rename, change or delete it." },
  } };
  spec.components.schemas.SegmentInput = objectSchema({ name: { type: "string", minLength: 1, maxLength: 100, description: "Trimmed; unique (case-insensitive) among the site's shared segments, or among your personal segments." }, type: { enum: ["personal", "site"], default: "personal" }, filters: storedFilters }, ["name", "filters"]);
  spec.components.schemas.SegmentUpdate = objectSchema({ name: spec.components.schemas.SegmentInput.properties.name, type: { enum: ["personal", "site"], description: "Sharing or unsharing needs site editor access; unsharing makes it your personal segment." }, filters: storedFilters }, []);
  const segmentOperation = (method: string, summary: string, description: string, body?: string, path = segmentPath) => ({
    operationId: method + path.replace(/[^a-zA-Z0-9]+/g, "_"), tags: ["Dashboard segments"], summary, description, security: [{ dashboardSession: [] }],
    parameters: path.includes("{segmentId}") ? [siteParameter, { in: "path", name: "segmentId", required: true, schema: { type: "string" } }] : [siteParameter],
    ...(body ? { requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/" + body } } } } } : {}),
    responses: { "200": { description: "Success" }, "400": { description: "Invalid name, type or filters" }, "401": { description: "A dashboard session is required" }, "403": { description: "Site editor access required for site segments" }, "404": { description: "Site or segment is outside your access" }, "409": { description: "Name already used in this scope, or 100 segments in this scope" } },
  });
  spec.paths[segmentPath] = {
    get: { ...segmentOperation("get", "List saved segments", "The site's shared segments and your personal segments, shared first. Not available to public share readers."), responses: { "200": { description: "Saved segments", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/SavedSegment" } } } } }, "401": { description: "A dashboard session is required" }, "404": { description: "Site is outside your access" } } },
    post: segmentOperation("post", "Save a segment", "Any member who can view the dashboard may save a personal segment. Site segments need site editor access.", "SegmentInput"),
  };
  spec.paths[segmentPath + "/{segmentId}"] = {
    put: segmentOperation("put", "Update a segment", "Rename, change filters or change sharing. Every view using the segment follows the change.", "SegmentUpdate", segmentPath + "/{segmentId}"),
    delete: segmentOperation("delete", "Delete a segment", "Links that still reference the segment then return 404.", undefined, segmentPath + "/{segmentId}"),
  };
  const annotationPath = "/api/sites/{id}/annotations";
  const annotationText = { type: "string", minLength: 1, maxLength: 200, description: "Plain text on one line, trimmed; 200 characters at most. Clients must render it escaped." };
  const annotationTime = { oneOf: [{ type: "integer", description: "UTC epoch milliseconds" }, { type: "string", format: "date-time", description: "ISO 8601 with Z or an offset" }], description: "Between 2000 and one year from now. Displayed in the site timezone." };
  spec.components.schemas.Annotation = { type: "object", required: ["id", "siteId", "timestamp", "text", "source", "creator", "createdAt", "updatedAt"], properties: {
    id: { type: "string" }, siteId: { type: "string" }, timestamp: { type: "integer", description: "UTC epoch milliseconds; a point in time (ranges are not supported)." },
    text: annotationText, source: { enum: ["console", "api", "integration"], description: "console: added in the dashboard; api: a Sites API key; integration: an SDK host such as a deployment platform." },
    creator: { type: "object", required: ["type", "id", "name"], properties: { type: { enum: ["user", "apiKey", "integration"] }, id: { type: ["string", "null"] }, name: { type: ["string", "null"] } }, description: "id and name are null once the member, key or client is deleted." },
    createdAt: { type: "integer" }, updatedAt: { type: "integer" },
  } };
  spec.components.schemas.AnnotationInput = objectSchema({ text: annotationText, timestamp: { ...annotationTime, description: annotationTime.description + " Defaults to now." } }, ["text"]);
  spec.components.schemas.AnnotationUpdate = objectSchema({ text: annotationText, timestamp: annotationTime }, []);
  const annotationOperation = (method: string, summary: string, description: string, body?: string, path = annotationPath) => ({
    operationId: method + path.replace(/[^a-zA-Z0-9]+/g, "_"), tags: ["Dashboard annotations"], summary, description, security: [{ dashboardSession: [] }],
    parameters: path.includes("{annotationId}") ? [siteParameter, { in: "path", name: "annotationId", required: true, schema: { type: "string" } }] : [siteParameter],
    ...(body ? { requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/" + body } } } } } : {}),
    responses: { "200": { description: "Success", ...(body ? { content: { "application/json": { schema: { $ref: "#/components/schemas/Annotation" } } } } : {}) }, "400": { description: "Invalid text or timestamp" }, "401": { description: "A dashboard session is required" }, "403": { description: "Site editor access required" }, "404": { description: "Site or annotation is outside your access" }, "409": { description: "The site already has 1000 annotations" } },
  });
  spec.paths[annotationPath] = {
    get: { ...annotationOperation("get", "List chart annotations", "Annotations in [start, end), newest first. Members and site guests who can view the dashboard may list them; public share readers cannot."),
      parameters: [siteParameter, ...["start", "end"].map((name) => ({ in: "query", name, schema: { type: "integer", minimum: 0 }, description: (name === "start" ? "Inclusive" : "Exclusive") + " UTC epoch milliseconds" })), { in: "query", name: "limit", schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } }],
      responses: { "200": { description: "Annotations, whether more match than limit, and whether you may manage them", content: { "application/json": { schema: { type: "object", required: ["annotations", "hasMore", "canEdit"], properties: { annotations: { type: "array", items: { $ref: "#/components/schemas/Annotation" } }, hasMore: { type: "boolean" }, canEdit: { type: "boolean" } } } } } }, "400": { description: "Invalid range or limit" }, "401": { description: "A dashboard session is required" }, "404": { description: "Site is outside your access" } } },
    post: annotationOperation("post", "Add a chart annotation", "Team owners, admins and editors, and site editor grants. Recorded with source console.", "AnnotationInput"),
  };
  spec.paths[annotationPath + "/{annotationId}"] = {
    put: annotationOperation("put", "Update a chart annotation", "Change the text or time of any annotation on the site, whoever added it.", "AnnotationUpdate", annotationPath + "/{annotationId}"),
    delete: annotationOperation("delete", "Delete a chart annotation", "Site editors may delete any annotation on the site.", undefined, annotationPath + "/{annotationId}"),
  };
  for (const suffix of ["/report", "/seo"]) {
    const path = "/api/sites/{id}" + suffix;
    spec.paths[path] = { post: {
      operationId: "post" + path.replace(/[^a-zA-Z0-9]+/g, "_"), tags: ["Legacy dashboard"], deprecated: true,
      summary: suffix === "/report" ? "Legacy report dispatcher" : "Legacy combined SEO report",
      description: "Compatibility endpoint for existing dashboard clients only. New dashboard clients and MCP tools use the dedicated card operations. Do not build new integrations on this dispatcher.",
      security: [{ dashboardSession: [] }, {}], parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
      requestBody: { required: true, content: { "application/json": { schema: { type: "object", description: "Existing legacy request contract." } } } },
      responses: { "200": { description: "Legacy response" }, "400": { description: "Invalid request" }, "401": { description: "Dashboard session required" }, "403": { description: "Not permitted" }, "404": { description: "Not found or outside authorized scope" } },
    } };
  }
  spec.components.securitySchemes.dashboardSession = { type: "apiKey", in: "cookie", name: "mizu.session_token", description: "Existing Better Auth dashboard session (HTTPS deployments may use the __Secure- cookie prefix). Public sites allow anonymous reads only for enabled sections. Stats/Sites Bearer API keys and MCP OAuth tokens do not authenticate these dashboard routes." };
  spec.info.description += " Dashboard card endpoints are separately documented with session/public access, not Stats/Sites Bearer authentication. MCP exposes dedicated card tools through its separate OAuth transport.";
  return spec;
}
