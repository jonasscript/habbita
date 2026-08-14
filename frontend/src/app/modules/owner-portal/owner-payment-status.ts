import { OwnerPayment } from './owner-portal.service';

export function ownerPaymentStatusLabel(status: OwnerPayment['status'] | string): string {
  const labels: Record<string, string> = {
    PENDING: 'Pendiente',
    PARTIAL: 'Pago parcial',
    PAID: 'Pagado',
    OVERDUE: 'Vencido',
  };
  return labels[status] || 'Pendiente';
}

export function ownerPaymentStatusSeverity(status: OwnerPayment['status'] | string): 'success' | 'warning' | 'danger' | 'info' | 'secondary' {
  const severities: Record<string, 'success' | 'warning' | 'danger' | 'info' | 'secondary'> = {
    PENDING: 'warning',
    PARTIAL: 'info',
    PAID: 'success',
    OVERDUE: 'danger',
  };
  return severities[status] || 'secondary';
}
