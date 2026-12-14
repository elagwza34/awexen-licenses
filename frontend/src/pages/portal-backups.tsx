import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { getPortalSessionRevision, portalApi, type PortalBackup } from '@/lib/portal-api';
import { usePortalSession } from '@/hooks/use-portal';
import { date } from '@/lib/portal-format';

export function PortalBackupsPage() {
  usePortalSession();
  return <BackupSession key={getPortalSessionRevision()} />;
}

function BackupSession() {
  const revision = getPortalSessionRevision();
  const [selected, setSelected] = useState('');
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [downloading, setDownloading] = useState('');
  const [message, setMessage] = useState('');
  const [deleting, setDeleting] = useState('');
  const companies = useQuery({ queryKey: ['portal', 'backup-companies', revision], queryFn: portalApi.backupCompanies });
  const company = companies.data?.find((row) => row.id === selected) ?? companies.data?.[0];
  const records = useQuery({
    queryKey: ['portal', 'backups', revision, company?.id, page, filter],
    queryFn: () => portalApi.backups(company!.id, page, filter),
    enabled: Boolean(company),
  });

  const usage = useQuery({
    queryKey: ['portal', 'backup-storage', revision, company?.id],
    queryFn: () => portalApi.backupStorage(company!.id),
    enabled: Boolean(company),
  });

  const restores = useQuery({
    queryKey: ['portal', 'backup-restore-history', revision, company?.id],
    queryFn: () => portalApi.backupRestoreHistory(company!.id),
    enabled: Boolean(company),
  });

  async function remove(backup: PortalBackup) {
    if (!company || !window.confirm('حذف النسخة السحابية بتاريخ ' + date(backup.createdAt) +
      ' وحجم ' + BigInt(backup.sizeBytes).toLocaleString('ar') + ' بايت؟')) return;
    setDeleting(backup.id);
    setMessage('');
    try {
      await portalApi.deleteBackup(company.id, backup.id);
      await Promise.all([records.refetch(), usage.refetch()]);
      setMessage('تمت إزالة النسخة من القائمة. سيُحذف الملف في الخلفية.');
    } catch {
      setMessage('تعذّر حذف النسخة. قد تكون أحدث نسخة محمية.');
    } finally {
      setDeleting('');
    }
  }

  async function download(backupId: string) {
    if (!company) return;
    setDownloading(backupId);
    setMessage('');
    try {
      const archive = await portalApi.downloadBackup(company.id, backupId);
      const url = URL.createObjectURL(archive);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'pms-' + backupId + '.pmscloud';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage('تم تنزيل النسخة المشفّرة.');
    } catch {
      setMessage('تعذّر تنزيل النسخة. تحقّق من الجلسة وحاول مرة أخرى.');
    } finally {
      setDownloading('');
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>النسخ الاحتياطية</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {companies.isPending && <p role="status">جارٍ تحميل الشركات…</p>}
        {companies.isError && <p role="alert">تعذّر تحميل الشركات.</p>}
        {companies.isSuccess && !company && <p>لا توجد شركات مرتبطة بالنسخ الاحتياطي.</p>}
        {company && <>
          <label className="flex flex-wrap items-center gap-3">
            الشركة
            <select className="rounded-md border bg-background p-2" value={company.id}
              onChange={(event) => { setSelected(event.target.value); setPage(0); setMessage(''); }}>
              {companies.data?.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
            </select>
          </label>
          {usage.data && <p className="text-sm text-muted-foreground">
            المساحة المحجوزة: {BigInt(usage.data.reservedBytes).toLocaleString('ar')} من {BigInt(usage.data.quotaBytes).toLocaleString('ar')} بايت
          </p>}
          {usage.data && <p className="text-sm text-muted-foreground">
            سياسة الاحتفاظ للنسخ الجديدة: {usage.data.retentionDays} يوم.
            {!usage.data.cloudUploadsEnabled && ' الرفع السحابي متوقف وفق سياسة الشركة.'}
          </p>}
          <details className="text-sm"><summary>استعادة البيانات بأمان</summary>
            نزّل النسخة المشفّرة واحتفظ بها في مكان آمن. للاستعادة على جهاز بديل، فعّل خادم الشركة بنفس الرخصة أولاً.
            يتطلب استرداد المفتاح المُدار التحقق من كلمة مرور حسابك. لا ترسل كلمة المرور أو مفتاح الاستعادة للدعم.
          </details>
          <label>نوع النسخة
            <select className="mx-2 rounded border bg-background p-2" value={filter} onChange={e => { setFilter(e.target.value); setPage(0); }}>
              <option value="">الكل</option><option value="manual">يدوية</option><option value="automatic">تلقائية</option>
            </select>
          </label>
          {records.isPending && <p role="status">جارٍ تحميل النسخ…</p>}
          {records.isError && <p role="alert">تعذّر تحميل النسخ الاحتياطية.</p>}
          {records.isSuccess && records.data.length === 0 && <p>لا توجد نسخ احتياطية في هذه الصفحة.</p>}
          <ul className="divide-y">
            {records.data?.map((backup) => (
              <li className="flex flex-wrap items-center justify-between gap-3 py-3" key={backup.id}>
                <div>
                  <p>تم التحقق من سلامة الملف · {backup.backupType === 'automatic' ? 'تلقائية' : backup.backupType === 'manual' ? 'يدوية' : 'نسخة سابقة'}
                    {backup.sourceLicenseId && ' · رخصة رقم ' + backup.sourceLicenseId}</p>
                  <p>{date(backup.createdAt)} · {BigInt(backup.sizeBytes).toLocaleString('ar')} بايت</p>
                  <p className="text-sm text-muted-foreground">الإصدار {backup.applicationVersion} · تنتهي {date(backup.expiresAt)}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => window.prompt(
                  'انسخ رقم النسخة ثم افتح النسخ السحابي في PMS على سيرفر الشركة واختر ربط الحساب أو استعادة نسخة. لن تتغير البيانات قبل تأكيد المالك.',
                  backup.id)}>استعادة في PMS</Button>
                <Button disabled={Boolean(downloading || deleting)} variant="outline" onClick={() => void download(backup.id)}>
                  {downloading === backup.id ? 'جارٍ التنزيل…' : 'تنزيل النسخة المشفّرة'}
                </Button>
                <Button disabled={Boolean(downloading || deleting)} variant="outline" onClick={() => void remove(backup)}>
                  {deleting === backup.id ? 'جارٍ الحذف…' : 'حذف النسخة السحابية'}
                </Button>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button variant="outline" disabled={page === 0 || records.isFetching} onClick={() => setPage(page - 1)}>السابق</Button>
            <Button variant="outline" disabled={records.data?.length !== 25 || records.isFetching} onClick={() => setPage(page + 1)}>التالي</Button>
          </div>
          <section className="space-y-2">
            <h3 className="font-semibold">سجل الاستعادة</h3>
            <p className="text-sm text-muted-foreground">الاستعادة تتطلب خادماً مسجلاً للشركة ومفتاح الاستعادة المعتمد.</p>
            {restores.isPending && <p role="status">جارٍ تحميل سجل الاستعادة…</p>}
            {restores.isError && <p role="alert">تعذّر تحميل سجل الاستعادة.</p>}
            {restores.isSuccess && restores.data.length === 0 && <p>لا توجد عمليات استعادة مسجلة.</p>}
            <ul className="divide-y">{restores.data?.map((restore) => (
              <li className="flex flex-wrap justify-between gap-2 py-2" key={restore.id}>
                <span>{date(restore.startedAt)}</span>
                <span>{restore.succeeded === null ? 'لم تُسجل النتيجة' : restore.succeeded ? 'نجحت' : 'فشلت'}</span>
              </li>
            ))}</ul>
          </section>
        </>}
        {message && <p role="status">{message}</p>}
      </CardContent>
    </Card>
  );
}
