export type DetailKind = 'pages' | 'events' | 'sessions' | 'realtime';
export type DetailRow = {
  id: string; name: string; visitors: number; visits: number; pageviews: number; events: number;
  bounceRate: number | null; duration: number | null; startedAt?: number;
  entryPage?: string; exitPage?: string; source?: string; latitude?: number; longitude?: number; country?: string; city?: string; browser?: string; os?: string; device?: string;
  trend?: { date: string; value: number }[];
};
export type DetailReport = { rows: DetailRow[]; hasMore: boolean; total: number; };
export type TimelineEvent = { id: string; name: string; pathname: string; time: number; props: Record<string, unknown>; };
