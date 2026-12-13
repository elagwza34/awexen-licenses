import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/input';
import { portalApi } from '@/lib/portal-api';
import { Mail, Ticket, HelpCircle, Send } from 'lucide-react';

const SUPPORT_TYPES = [
  { value: 'LICENSE', label: 'مشكلة في الترخيص' },
  { value: 'PAYMENT', label: 'مشكلة في الدفع' },
  { value: 'ACTIVATION', label: 'مشكلة في التفعيل' },
  { value: 'TECHNICAL', label: 'مشكلة تقنية' },
  { value: 'GENERAL', label: 'استفسار عام' },
  { value: 'FEATURE', label: 'طلب ميزة جديدة' },
];

export function PortalSupportPage() {
  const navigate = useNavigate();
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [ticketId, setTicketId] = useState<number | null>(null);
  const [formData, setFormData] = useState({
    type: '',
    subject: '',
    description: '',
  });

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    try {
      const result = await portalApi.createTicket({
        subject: formData.subject,
        type: formData.type,
        description: formData.description,
      });
      setTicketId(result.id);
      setSubmitted(true);
    } catch {
      // Error is shown via toast by the portal request handler
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-bold">تذكرة الدعم</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            تم إرسال طلب الدعم بنجاح.
          </p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Ticket className="size-5 text-primary" />
              تفاصيل التذكرة
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex items-start gap-3">
              <Mail className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">رقم التذكرة</p>
                <p className="truncate text-sm font-medium ltr">#{ticketId}</p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <HelpCircle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">نوع المشكلة</p>
                <p className="truncate text-sm font-medium">
                  {SUPPORT_TYPES.find((t) => t.value === formData.type)?.label ?? formData.type}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <Ticket className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">الحالة</p>
                <p className="truncate text-sm font-medium">جديدة</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-end">
          <Button variant="outline" onClick={() => navigate('/portal')}>
            العودة للرئيسية
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold">الدعم الفني</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          إذا واجهتك مشكلة في الترخيص أو التفعيل أو الدفع، يمكنك فتح تذكرة دعم
          وسيتواصل معك فريق الدعم خلال ساعات العمل.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <HelpCircle className="size-5" />
            فتح تذكرة دعم جديدة
          </CardTitle>
          <CardDescription>
            اختر نوع المشكلة واكتب وصفًا detallًا لمساعدتنا في حل مشكلتك بسرعة.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>نوع المشكلة</Label>
                <Select
                  value={formData.type}
                  onValueChange={(value) => setFormData({ ...formData, type: value ?? '' })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="اختر نوع المشكلة" />
                  </SelectTrigger>
                  <SelectContent>
                    {SUPPORT_TYPES.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>عنوان المشكلة</Label>
                <Input
                  value={formData.subject}
                  onChange={(event) => setFormData({ ...formData, subject: event.target.value })}
                  placeholder="مثال: لا أستطيع تفعيل الترخيص على الجهاز الجديد"
                  required
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label>وصف المشكلة</Label>
              <Textarea
                value={formData.description}
                onChange={(event) => setFormData({ ...formData, description: event.target.value })}
                placeholder="اشرح المشكلة التي تواجهها بالتفصيل، بما في ذلك رقم الترخيص إذا كان متاحًا..."
                className="min-h-[200px]"
                required
              />
            </div>

            <div className="flex justify-end pt-4">
              <Button type="submit" disabled={submitting} className="gap-2">
                {submitting ? 'جار الإرسال...' : 'إرسال التذكرة'}
                <Send className="size-4" />
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
