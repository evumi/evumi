import * as m from "@evumi/i18n/messages";
import { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button } from '@evumi/ui/components/button';
import { Input } from '@evumi/ui/components/input';
import { Label } from '@evumi/ui/components/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@evumi/ui/components/select';
import { formatNumber } from '@evumi/ui';
import { Upload, FileArchive, Check } from 'lucide-react';
import type { Site } from '@evumi/shared';
import { api, ApiError } from '../../lib/api';

/** How the analytics service read an Umami export; stored with the import and shown in its preview. */
export type UmamiDetails = {
  format: 'umami-events';
  visitKey: 'visit_id' | 'session_hour';
  ignoredFiles: string[];
  range: { startDate: string; endDate: string; collectedFrom: string | null };
  rows: { read: number; pageviews: number; events: number; skipped: { invalid: number; otherEventTypes: number; outsideRequestedRange: number; collectedData: number; unfinishedDay: number } };
  missingColumns: string[];
};
const size = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KiB` : `${(bytes / 1024 / 1024).toFixed(2)} MiB`;

/** Site settings → Imports → Umami: upload one website's event export for validation. */
export function UmamiImport({ site, canManage, onChange }: { site: Site; canManage: boolean; onChange: () => void }) {
  const base = `/api/sites/${site.id}/imports`;
  const input = useRef<HTMLInputElement>(null), uploadId = useRef<string | null>(null);
  const [file, setFile] = useState<File | null>(null), [timezone, setTimezone] = useState(site.timezone), [progress, setProgress] = useState(0);
  const [startDate, setStartDate] = useState(''), [endDate, setEndDate] = useState('');
  const rangeError = startDate && endDate && startDate > endDate ? m.umami_import_range_invalid() : '';
  const upload = useMutation({ meta: { successMessage: m.file_uploaded_validation_is_in_1ab37a() }, mutationFn: async () => {
    if (!file) throw new Error(m.select_an_export_file_4d9b44());
    if (!uploadId.current) uploadId.current = (await api<{ id: string }>(base, { source: 'umami', filename: file.name, bytes: file.size, timezone })).id;
    const query = new URLSearchParams({ ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {}) }).toString();
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest(); xhr.open('PUT', `${base}/${uploadId.current}/upload${query ? `?${query}` : ''}`); xhr.withCredentials = true; xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.upload.onprogress = e => { if (e.lengthComputable) setProgress(Math.min(99, Math.round(e.loaded / e.total * 100))); };
      xhr.onerror = () => reject(new Error(m.upload_interrupted_please_try_again_5647ce())); xhr.timeout = 10 * 60 * 1000; xhr.ontimeout = () => reject(new Error(m.upload_timed_out_please_try_d5c73a()));
      xhr.onload = () => { let data: { error?: string } = {}; try { data = JSON.parse(xhr.responseText); } catch {} if (xhr.status >= 200 && xhr.status < 300) resolve(); else reject(new ApiError(xhr.status, data.error || m.upload_failed_219481())); };
      xhr.send(file);
    });
    setProgress(100); uploadId.current = null; setFile(null); if (input.current) input.current.value = '';
  }, onSettled: onChange });
  const locked = upload.isPending || !!uploadId.current;
  return <>
    <div className="mb-5 space-y-2 rounded-md bg-muted/60 px-4 py-3 text-sm leading-6 text-muted-foreground">
      <p>{m.umami_import_how()} <a className="text-primary hover:underline" href="/docs/guides/queries#imported-history" target="_blank" rel="noreferrer">{m.umami_import_guide()}</a></p>
      <p>{m.umami_import_scope()}</p>
    </div>
    {canManage ? <div className="max-w-md space-y-5">
      <div className="space-y-2"><Label htmlFor="umami-import-file">{m.export_file_5fc9b8()}</Label>
        <Input ref={input} id="umami-import-file" type="file" accept=".csv,.gz,.zip" className="hidden" disabled={upload.isPending} onChange={e => { setFile(e.target.files?.[0] || null); uploadId.current = null; upload.reset(); setProgress(0); }}/>
        <Button variant="outline" iconLeft={<FileArchive/>} disabled={upload.isPending} onClick={() => input.current?.click()}>{m.choose_file_822fb3()}</Button>
        {file ? <p className="break-all text-sm">{file.name} <span className="text-muted-foreground">· {size(file.size)}</span></p> : <p className="text-xs text-muted-foreground">{m.umami_import_file_help()}</p>}</div>
      <div className="space-y-2"><Label htmlFor="umami-import-timezone">{m.umami_import_timezone()}</Label>
        <Select value={timezone} disabled={locked} onValueChange={setTimezone}><SelectTrigger id="umami-import-timezone"><SelectValue/></SelectTrigger><SelectContent>{[...new Set([site.timezone, 'UTC', ...Intl.supportedValuesOf('timeZone')])].map(zone => <SelectItem key={zone} value={zone}>{zone}</SelectItem>)}</SelectContent></Select>
        <p className="text-xs text-muted-foreground">{m.umami_import_timezone_help()}</p></div>
      <fieldset className="space-y-2"><legend className="text-sm font-medium">{m.umami_import_range()}</legend>
        <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2">
          <div className="space-y-1.5"><Label htmlFor="umami-import-start" className="text-xs font-normal text-muted-foreground">{m.umami_import_range_start()}</Label><Input id="umami-import-start" type="date" value={startDate} max={endDate || undefined} disabled={locked} aria-invalid={!!rangeError} onChange={e => setStartDate(e.target.value)}/></div>
          <div className="space-y-1.5"><Label htmlFor="umami-import-end" className="text-xs font-normal text-muted-foreground">{m.umami_import_range_end()}</Label><Input id="umami-import-end" type="date" value={endDate} min={startDate || undefined} disabled={locked} aria-invalid={!!rangeError} aria-describedby="umami-import-range-help" onChange={e => setEndDate(e.target.value)}/></div>
        </div>
        {rangeError && <p role="alert" className="text-sm text-destructive">{rangeError}</p>}
        <p id="umami-import-range-help" className="text-xs leading-5 text-muted-foreground">{m.umami_import_range_help()}</p></fieldset>
      {upload.isPending && <div role="status" className="space-y-2 text-xs text-muted-foreground"><div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary" style={{ width: `${progress}%` }}/></div>{m.uploading_4f6906()} {progress}%</div>}
      {upload.error && <p role="alert" className="text-sm text-destructive">{upload.error.message}</p>}
      {upload.isSuccess && <p role="status" className="flex items-center gap-1.5 text-sm text-success"><Check className="size-4"/>{m.upload_complete_see_the_import_914ebc()}</p>}
      <Button iconLeft={<Upload/>} disabled={!file || upload.isPending || !!rangeError} aria-busy={upload.isPending} onClick={() => upload.mutate()}>{upload.isPending ? m.uploading_ce1c9d() : uploadId.current ? m.retry_upload_732992() : m.upload_and_validate_599a57()}</Button>
    </div> : <p className="text-sm text-muted-foreground">{m.only_team_owners_and_administrators_620b97()}</p>}
  </>;
}

/** What was read from the export and what was left out, so the numbers can be checked before publishing. */
export function UmamiImportNote({ details }: { details?: UmamiDetails | null }) {
  if (details?.format !== 'umami-events') return null;
  const { rows, range } = details, skipped = rows.skipped;
  const notes = [
    skipped.collectedData > 0 && range.collectedFrom ? m.umami_import_note_collected({ date: range.collectedFrom, count: formatNumber(skipped.collectedData) }) : '',
    skipped.unfinishedDay > 0 ? m.umami_import_note_unfinished({ count: formatNumber(skipped.unfinishedDay) }) : '',
    skipped.outsideRequestedRange > 0 ? m.umami_import_note_outside({ count: formatNumber(skipped.outsideRequestedRange) }) : '',
    skipped.invalid > 0 ? m.umami_import_note_invalid({ count: formatNumber(skipped.invalid) }) : '',
    skipped.otherEventTypes > 0 ? m.umami_import_note_other({ count: formatNumber(skipped.otherEventTypes) }) : '',
    details.visitKey === 'session_hour' ? m.umami_import_note_visits() : '',
    details.missingColumns.length ? m.umami_import_note_missing({ columns: details.missingColumns.join(', ') }) : '',
    details.ignoredFiles.length ? m.umami_import_note_ignored({ files: details.ignoredFiles.join(', ') }) : '',
  ].filter(Boolean);
  return <div className="space-y-1.5 rounded-md bg-muted/60 px-4 py-3 text-sm leading-6">
    <p>{m.umami_import_note_summary({ pageviews: formatNumber(rows.pageviews), events: formatNumber(rows.events), start: range.startDate, end: range.endDate })}</p>
    {notes.length > 0 && <ul className="list-disc space-y-1 pl-5 text-xs leading-5 text-muted-foreground">{notes.map(note => <li key={note} className="break-words">{note}</li>)}</ul>}
    <p className="text-xs leading-5 text-muted-foreground">{m.umami_import_note_limits()}</p>
  </div>;
}
