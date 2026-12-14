import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

const labels = {
  enabled: 'الرفع السحابي', manual: 'الرفع اليدوي', automatic: 'الرفع التلقائي',
  intervalHours: 'الفاصل بالساعات', quotaBytes: 'السعة بالبايت', maxArchiveBytes: 'حد الملف بالبايت',
  maxCount: 'عدد النسخ', retentionDays: 'الاحتفاظ بالأيام', download: 'التنزيل', restore: 'الاستعادة',
};
type Values = Record<string, number | boolean>;
type Policy = { history?: { id: string; company: { name: string }; sizeBytes: string; createdAt: string; verifiedAt: string | null; deletedAt: string | null }[]; base: Values; effective: Values; overrides: Values; reservedBytes: string; count: number };
function show(v: number | boolean) {
  if (typeof v === 'boolean') return v ? 'مسموح' : 'متوقف';
  return [0, Number.MAX_SAFE_INTEGER, 2147483647].includes(v) ? 'حسب حدود الشركة' : v.toLocaleString('ar');
}

export function LicenseBackupPolicy({ id, editable }: { id: number; editable: boolean }) {
  const path = '/admin/backups/licenses/' + id + '/policy';
  const query = useQuery({ queryKey: ['license-backup-policy', id], queryFn: () => api.get<Policy>(path) });
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const data = query.data;
  if (!data) return <p>{query.isError ? 'تعذّر قراءة سياسة النسخ' : 'جارٍ تحميل سياسة النسخ…'}</p>;
  return <Card><CardHeader><CardTitle>النسخ السحابي</CardTitle></CardHeader><CardContent>
    <p>المحجوز {BigInt(data.reservedBytes).toLocaleString('ar')} بايت · {data.count} نسخة. تظل حدود الشركة والتخزين العام سارية.</p>
    <form key={query.dataUpdatedAt} onSubmit={async e => {
      e.preventDefault();
      const overrides: Values = {};
      new FormData(e.currentTarget).forEach((v,k) => {
        if (v !== '') overrides[k] = typeof data.base[k] === 'boolean' ? v === 'true' : Number(v);
      });
      setSaving(true);
      try {
        await api.put(path, { overrides });
        await query.refetch();
        setMessage('تم حفظ الإعدادات');
      } catch { setMessage('تعذّر حفظ الإعدادات. تحقق من الحدود والصلاحيات.'); }
      finally { setSaving(false); }
    }}>
      <div className="overflow-auto"><table className="w-full text-start text-sm">
        <thead><tr>{['الإعداد','الخطة','القيمة المطبقة للرخصة','تخصيص'].map(t => <th className="p-2 text-start" key={t}>{t}</th>)}</tr></thead>
        <tbody>{Object.entries(labels).map(([k,title]) => <tr key={k} className="border-t">
          <td>{title}</td><td>{show(data.base[k])}</td><td>{show(data.effective[k])}</td>
          <td>{typeof data.base[k] === 'boolean' ?
            <select className="rounded border bg-background p-2" disabled={!editable} aria-label={title} name={k} defaultValue={String(data.overrides[k] ?? '')}>
              <option value="">وراثة</option><option value="true">مسموح</option><option value="false">متوقف</option>
            </select> :
            <input className="w-36 rounded border bg-background p-2" disabled={!editable} aria-label={title} type="number" min="1" name={k}
              defaultValue={String(data.overrides[k] ?? '')} placeholder="وراثة" />}</td>
        </tr>)}</tbody>
      </table></div>
      {editable && <Button type="submit" disabled={saving}>حفظ سياسة الرخصة</Button>}
      <p role="status">{message}</p>
    </form>
    <details className="mt-3"><summary>أحدث 25 نسخة وحجزًا</summary>
      <ul className="divide-y">{data.history?.map(b => <li key={b.id} className="py-2">
        {b.company.name} · {new Date(b.createdAt).toLocaleString('ar')} · {BigInt(b.sizeBytes).toLocaleString('ar')} بايت ·
        {b.deletedAt ? ' بانتظار الحذف' : b.verifiedAt ? ' تم التحقق' : ' غير مكتملة'}
      </li>)}</ul>
    </details>
  </CardContent></Card>;
}

export function BackupEnrollment({licenseKey,customerId,customerName,canProvision}:{
  licenseKey:string; customerId:number; customerName:string; canProvision:boolean;
}) {
  const [fingerprint, setFingerprint] = useState('');
  const [company, setCompany] = useState('');
  const [install, setInstall] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function perform(action: () => Promise<string>) {
    setBusy(true);
    try { setMessage(await action()); }
    catch { setMessage('تعذّر إتمام الخطوة. راجع الصلاحيات وسجل التدقيق قبل إعادة المحاولة.'); }
    finally { setBusy(false); }
  }
  return <Card><CardContent className="pt-5"><details>
    <summary>ربط خادم النسخ الاحتياطي · {customerName}</summary>
    <div className="mt-4 space-y-3">
      <p>تحقّق من هوية المالك وتخصيص قاعدة البيانات لشركة واحدة. هذا المسار لا يستبدل خادمًا مسجلًا.</p>
      <label className="grid">بصمة خادم PMS
        <input dir="ltr" className="rounded border bg-background p-2" value={fingerprint} disabled={busy}
          onChange={e => {setFingerprint(e.target.value.trim()); setInstall('');}} />
      </label>
      <Button disabled={busy || !/^[A-Za-z0-9+/]{32}$/.test(fingerprint)} onClick={() => {
        if (!confirm('تسجيل هذا الخادم لأول مرة على رخصة ' + customerName + '؟')) return;
        void perform(async () => {
          const r = await api.post<{installationId:string}>('/pms-installations/register-server',
            {licenseKey,serverFingerprint:fingerprint,approveReplacement:false,reason:'Initial company backup server enrollment'});
          setInstall(r.installationId);
          return 'تم التحقق من تسجيل الخادم';
        });
      }}>تسجيل الخادم</Button>
      {install && <p dir="ltr">{install}</p>}
      <label className="grid">معرّف شركة النسخ الحالية
        <input dir="ltr" className="rounded border bg-background p-2" value={company} disabled={busy}
          onChange={e=>setCompany(e.target.value.trim())}/>
      </label>
      {canProvision && <Button variant="outline" disabled={busy || !install || !!company} onClick={()=>{
        const name=prompt('أنشئ شركة فقط إذا لم يكن لها سجل نسخ سابق. اكتب الاسم المعتمد للشركة.');
        if (!name?.trim()) return;
        void perform(async()=>{
          const r=await api.post<{id:string}>('/admin/backups/companies',{customerId,name:name.trim()});
          setCompany(r.id);
          await api.post('/admin/backups/companies/'+r.id+'/keys/rotate',{});
          return 'تم إنشاء الشركة ومفتاح الاستعادة. أكمل الربط.';
        });
      }}>إنشاء شركة ومفتاح جديدين</Button>}
      <Button disabled={busy || !install || !/^[0-9a-f-]{36}$/i.test(company)} onClick={()=>{
        if (prompt('الربط دائم. أعد كتابة معرّف الشركة للتأكيد')!==company) return;
        void perform(async()=>{
          await api.put('/admin/backups/companies/'+company+'/installations/'+install,{});
          return 'تم الربط. استخدم معرّف الشركة عند إعداد PMS على الخادم.';
        });
      }}>تأكيد الربط</Button>
      <p role="status">{message}</p>
    </div>
  </details></CardContent></Card>;
}
