import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/utils';

interface BackupOverview {
  customers: number;
  available: number;
  pending: number;
  expired: number;
  reservedBytes: string;
  companies: BackupCompany[];
  restores: { id: string; startedAt: string; finishedAt: string | null; succeeded: boolean | null; backup: { company: { name: string } } }[];
}

interface BackupCompany {
  reservedBytes: string;
  id: string;
  name: string;
  customer: { name: string };
  lastVerifiedAt: string | null;
  quotaBytesOverride: string | null;
  retentionDaysOverride: number | null;
  maxArchiveBytesOverride: number | null;
  cloudUploadsEnabled: boolean;
}

function PolicyEditor({ company, onSave }: { company: BackupCompany; onSave: () => Promise<unknown> }) {
  const [quota, setQuota] = useState(company.quotaBytesOverride ?? '');
  const [retention, setRetention] = useState(String(company.retentionDaysOverride ?? ''));
  const [maxBytes, setMaxBytes] = useState(String(company.maxArchiveBytesOverride ?? ''));
  const [enabled, setEnabled] = useState(company.cloudUploadsEnabled);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const numberOrNull = (value: string) => value === '' ? null : Number(value);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setMessage('');
    try {
      await api.put('/admin/backups/companies/' + encodeURIComponent(company.id) + '/policy', {
        quotaBytesOverride: numberOrNull(quota),
        retentionDaysOverride: numberOrNull(retention),
        maxArchiveBytesOverride: numberOrNull(maxBytes),
        cloudUploadsEnabled: enabled,
      });
      await onSave();
      setMessage('تم حفظ سياسة النسخ الاحتياطي.');
    } catch {
      setMessage('تعذّر حفظ السياسة. تحقّق من القيم والصلاحيات.');
    } finally {
      setSaving(false);
    }
  }

  return <form className="space-y-3 rounded-md border p-4" onSubmit={(event) => void save(event)}>
    <h3 className="font-semibold">سياسة النسخ الاحتياطي · {company.name}</h3>
    <p className="text-sm text-muted-foreground">اترك الحقل فارغاً لاستخدام القيمة الافتراضية.</p>
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="grid gap-1">حصة التخزين بالبايت
        <input className="rounded-md border bg-background p-2" type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1"
          value={quota} onChange={(event) => setQuota(event.target.value)} />
      </label>
      <label className="grid gap-1">مدة الاحتفاظ بالأيام
        <input className="rounded-md border bg-background p-2" type="number" min="1" max="3650" step="1"
          value={retention} onChange={(event) => setRetention(event.target.value)} />
      </label>
      <label className="grid gap-1">الحد الأقصى للنسخة بالبايت
        <input className="rounded-md border bg-background p-2" type="number" min="92" max="536870912" step="1"
          value={maxBytes} onChange={(event) => setMaxBytes(event.target.value)} />
      </label>
    </div>
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
      السماح بالرفع السحابي
    </label>
    <Button type="submit" disabled={saving}>حفظ السياسة</Button>
    {message && <p role="status">{message}</p>}
  </form>;
}

type Archive = { id: string; company: { name: string; customer: { name: string } }; sourceLicenseId: number | null;
  sizeBytes: string; createdAt: string; backupType: string | null; status: string };
const states: Record<string, string> = { verified: 'تم التحقق', expired: 'منتهية', pending: 'قيد الرفع', interrupted: 'انقطع الرفع' };

function ArchiveSearch({ actor }: { actor?: number }) {
  const [filters, setFilters] = useState('');
  const [page, setPage] = useState(0);
  const rows = useQuery({ queryKey: ['admin', 'backup-search', actor, filters, page],
    queryFn: () => api.get<Archive[]>('/admin/backups/archives?page=' + page + filters) });
  return <section className="space-y-3">
    <h3 className="font-semibold">سجل النسخ</h3>
    <form className="flex flex-wrap items-end gap-2" onSubmit={e => {
      e.preventDefault();
      const query = new URLSearchParams();
      new FormData(e.currentTarget).forEach((v, k) => { if (v) query.set(k, String(v)); });
      setPage(0);
      setFilters('&' + query.toString());
    }}>
      {Object.entries({customer:'العميل',company:'الشركة',license:'رقم الرخصة',from:'من (UTC)',to:'إلى (UTC)'}).map(([name, label]) =>
        <label key={name} className="grid text-sm">{label}<input className="w-36 rounded border bg-background p-2" name={name}
          type={['from','to'].includes(name) ? 'date' : 'text'} maxLength={name === 'license' ? 9 : 100} /></label>)}
      <select className="rounded border bg-background p-2" name="type" aria-label="نوع النسخة"><option value="">كل الأنواع</option>
        <option value="manual">يدوية</option><option value="automatic">تلقائية</option></select>
      <select className="rounded border bg-background p-2" name="status" aria-label="حالة النسخة"><option value="">كل الحالات</option>
        {Object.entries(states).map(([key, value]) => <option value={key} key={key}>{value}</option>)}</select>
      <Button type="submit">بحث</Button>
    </form>
    {rows.isError && <p role="alert">تعذر تحميل السجل</p>}
    {rows.data?.length === 0 && <p>لا توجد نتائج</p>}
    <ul className="divide-y">{rows.data?.map(r => <li key={r.id} className="flex flex-wrap justify-between gap-2 py-2">
      <span>{r.company.customer.name} · {r.company.name} · رخصة {r.sourceLicenseId ?? '—'}</span>
      <span>{formatDateTime(r.createdAt)}</span><span>{BigInt(r.sizeBytes).toLocaleString('ar')} بايت</span>
      <span>{r.backupType === 'manual' ? 'يدوية' : r.backupType === 'automatic' ? 'تلقائية' : 'سابقة'} · {states[r.status]}</span>
    </li>)}</ul>
    <div className="flex gap-2"><Button variant="outline" disabled={!page} onClick={() => setPage(page-1)}>السابق</Button>
    <Button variant="outline" disabled={rows.data?.length !== 25} onClick={() => setPage(page+1)}>التالي</Button></div>
  </section>;
}

export function AdminBackupsPage() {
  const { can, admin } = useAuth();
  const [companyId, setCompanyId] = useState<string | null>(null);
  const overview = useQuery({
    queryKey: ['admin', 'backup-overview', admin?.id],
    queryFn: () => api.get<BackupOverview>('/admin/backups/overview'),
  });
  const data = overview.data;
  const company = data?.companies.find((row) => row.id === companyId);

  return (
    <Card>
      <CardHeader><CardTitle>إدارة النسخ الاحتياطية</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {overview.isPending && <p role="status">جارٍ تحميل النسخ الاحتياطية…</p>}
        {overview.isError && <p role="alert">تعذّر تحميل معلومات النسخ الاحتياطية.</p>}
        {data && <>
          <p>العملاء المستخدمون للتخزين السحابي · {data.customers}</p>
          <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div><dt>النسخ المتاحة</dt><dd>{data.available}</dd></div>
            <div><dt>الرفع غير المكتمل</dt><dd>{data.pending}</dd></div>
            <div><dt>بانتظار تنظيف النسخ المنتهية</dt><dd>{data.expired}</dd></div>
            <div><dt>المساحة المحجوزة بالبايت</dt><dd>{BigInt(data.reservedBytes).toLocaleString('ar')}</dd></div>
          </dl>
          {data.companies.length === 0 && <p>لا توجد شركات مهيأة للنسخ الاحتياطي.</p>}
          <ul className="divide-y">
            {data.companies.map((company) => (
              <li key={company.id} className="flex flex-wrap justify-between gap-2 py-3">
                <span>{company.name} · {company.customer.name}<small className="block" dir="ltr">{company.id}</small></span>
                <span>{BigInt(company.reservedBytes).toLocaleString("ar")} بايت</span>
                <span>{company.lastVerifiedAt ? formatDateTime(company.lastVerifiedAt) : 'لا توجد نسخة متحقّق منها'}</span>
                {can('backups.manage') && <Button variant="outline" size="sm" onClick={() => setCompanyId(company.id)}>
                  تعديل السياسة
                </Button>}
              </li>
            ))}
          </ul>
          {company && can('backups.manage') && <PolicyEditor key={company.id} company={company} onSave={overview.refetch} />}
          <ArchiveSearch actor={admin?.id} />
          <h3 className="font-semibold">عمليات الاستعادة الأخيرة</h3>
          {data.restores.length === 0 ? <p>لا توجد عمليات استعادة مسجلة.</p> :
            <ul className="divide-y">{data.restores.map((restore) => (
              <li key={restore.id} className="flex flex-wrap justify-between gap-2 py-2">
                <span>{restore.backup.company.name}</span>
                <span>{formatDateTime(restore.startedAt)}</span>
                <span>{restore.succeeded === null ? 'لم تُسجل النتيجة' : restore.succeeded ? 'نجحت' : 'فشلت'}</span>
              </li>
            ))}</ul>}
        </>}
      </CardContent>
    </Card>
  );
}
