import { useQuery } from '@tanstack/react-query';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/utils';

interface BackupOverview {
  available: number;
  pending: number;
  expired: number;
  reservedBytes: string;
  companies: { id: string; name: string; customer: { name: string }; lastVerifiedAt: string | null }[];
}

export function AdminBackupsPage() {
  const overview = useQuery({
    queryKey: ['admin', 'backup-overview'],
    queryFn: () => api.get<BackupOverview>('/admin/backups/overview'),
  });
  const data = overview.data;

  return (
    <Card>
      <CardHeader><CardTitle>إدارة النسخ الاحتياطية</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {overview.isPending && <p role="status">جارٍ تحميل النسخ الاحتياطية…</p>}
        {overview.isError && <p role="alert">تعذّر تحميل معلومات النسخ الاحتياطية.</p>}
        {data && <>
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
                <span>{company.name} · {company.customer.name}</span>
                <span>{company.lastVerifiedAt ? formatDateTime(company.lastVerifiedAt) : 'لا توجد نسخة متحقّق منها'}</span>
              </li>
            ))}
          </ul>
        </>}
      </CardContent>
    </Card>
  );
}
