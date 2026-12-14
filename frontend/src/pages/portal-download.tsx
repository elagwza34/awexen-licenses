import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Clock, Download, Loader2, Monitor, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { date } from '@/lib/portal-format';
import { portalApi } from '@/lib/portal-api';

/** Formats a byte count for a human reader. */
function fileSize(bytes: number | null): string {
  if (!bytes) return '—';
  const mb = bytes / 1_048_576;
  return mb >= 1 ? `${mb.toFixed(1)} ميجابايت` : `${Math.round(bytes / 1024)} كيلوبايت`;
}

/**
 * The installer, behind the payment gate.
 *
 * The gate is server-side — `canDownload` is a stored flag the owner sets — so
 * this page only reflects the decision. Hiding the button here is a courtesy
 * to the customer, not the control itself.
 */
export function PortalDownloadPage() {
  const [parameters]=useSearchParams();const planKey=parameters.get('planKey')??undefined;
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState('');
  const download = async () => {
    setDownloading(true); setDownloadError('');
    try {
      const result = await portalApi.installer(planKey);
      const url = new URL(result.release.downloadUrl, window.location.origin);
      if (url.protocol !== 'https:') throw new Error('رابط التنزيل غير متاح حالياً.');
      // A missing file may have been cached during a previous portal deployment.
      if (url.origin === window.location.origin && url.pathname.startsWith('/downloads/') && result.release.checksum) {
        url.searchParams.set('sha', result.release.checksum.slice(0, 16));
      }
      window.location.assign(url.href);
    } catch (error) { setDownloadError(error instanceof Error ? error.message : 'تعذر بدء التنزيل.'); }
    finally { setDownloading(false); }
  };
  const overview = useQuery({ queryKey: ['portal', 'overview'], queryFn: portalApi.overview });
  const eligible=useQuery({queryKey:['portal','installer',planKey],queryFn:()=>portalApi.installer(planKey),enabled:overview.data?.canDownload===true});

  if (overview.isLoading) {
    return (
      <div className="flex justify-center py-20">
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!overview.data) {
    return (
      <Card>
        <CardContent className="py-12 text-center text-sm text-muted-foreground">
          تعذّر تحميل بيانات التنزيل.
        </CardContent>
      </Card>
    );
  }

  const { canDownload } = overview.data;
  const latestRelease=eligible.data?.release;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold">تنزيل البرنامج</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          أحدث إصدار متاح لنظام Windows.
        </p>
      </div>

      {!canDownload ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-14 text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-warning/10">
              <ShieldAlert className="size-6 text-warning" />
            </div>
            <div>
              <p className="font-medium">التنزيل مقفل حالياً</p>
              <p className="mt-1 max-w-md text-sm text-muted-foreground">
                يُفتح التنزيل بعد تأكيد الدفع. أرسل صورة الحوالة من صفحة «الأنظمة والاشتراكات» وسنصدر
                الكود ونفتح التنزيل معاً.
              </p>
            </div>
          </CardContent>
        </Card>
      ) : latestRelease ? (
        <>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-3 space-y-0">
              <CardTitle className="flex items-center gap-2 text-base">
                <Download className="size-5" />
                الإصدار الحالي
              </CardTitle>
              <Badge variant="outline" dir="ltr">
                v{latestRelease.version} · build {latestRelease.buildNumber}
              </Badge>
            </CardHeader>
            <CardContent className="space-y-4">
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-muted-foreground">تاريخ الإصدار</dt>
                  <dd className="font-medium">{date(latestRelease.releasedAt)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">حجم الملف</dt>
                  <dd className="font-medium">{fileSize(latestRelease.fileSize)}</dd>
                </div>
              </dl>

              <Button onClick={download} disabled={downloading} className="w-full gap-2 sm:w-auto">
                  <Download className="size-4" />
                  تحميل الآن
              </Button>
              {downloadError && <p role="alert" className="text-sm text-destructive">{downloadError}</p>}
            </CardContent>
          </Card>

          {latestRelease.releaseNotes && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">ما الجديد</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="whitespace-pre-line text-sm text-muted-foreground">
                  {latestRelease.releaseNotes}
                </p>
              </CardContent>
            </Card>
          )}
        </>
      ) : (
        <Card>
          <CardContent className="py-12 text-center">
            <p className="font-medium">لا يوجد إصدار منشور بعد</p>
            <p className="mt-1 text-sm text-muted-foreground">
              الدفع مؤكَّد. سيظهر هنا أول إصدار ننشره.
            </p>
          </CardContent>
        </Card>
      )}

      {/* How to install, only relevant once the download is open */}
      {canDownload && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Monitor className="size-5" />
              خطوات التفعيل
            </CardTitle>
            <CardDescription>تثبيت وتفعيل مرة واحدة، ثم تشغيل محلي.</CardDescription>
          </CardHeader>
          <CardContent>
            <ol className="space-y-3 text-sm">
              {[
                'ثبّت البرنامج على جهازك.',
                'افتح «أكواد التفعيل» وانسخ الكود.',
                'الصق الكود في شاشة التفعيل — يُربط بجهازك تلقائياً.',
                'سجّل الدخول بنفس البريد الإلكتروني وكلمة المرور لحسابك هنا. الربط الأول يحتاج اتصال إنترنت.',
              ].map((step, index) => (
                <li key={step} className="flex items-start gap-3">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                    {index + 1}
                  </span>
                  <span className="pt-0.5">{step}</span>
                </li>
              ))}
            </ol>
            <p className="mt-4 text-sm text-muted-foreground">
              بيانات شغلك محفوظة على جهازك. بعد التفعيل والربط الأول، البرنامج يعمل محلياً ويتحقق من الترخيص حسب المدة المحددة في إعداداته.
            </p>
            <p className="mt-4 flex items-start gap-2 rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
              <Clock className="mt-0.5 size-3.5 shrink-0" />
              يُربط الكود بعدد الأجهزة المسموح في باقتك. لتغيير الأجهزة راجع الدعم الفني.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
