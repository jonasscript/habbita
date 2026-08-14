import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { OwnerPayment, OwnerPortalService } from '../owner-portal.service';
import { ownerPaymentStatusLabel, ownerPaymentStatusSeverity } from '../owner-payment-status';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-portal-history',
  standalone: true,
  imports: [CommonModule, TableModule, TagModule],
  templateUrl: './portal-history.component.html',
  styleUrl: './portal-history.component.css',
})
export class PortalHistoryComponent {
  private portal = inject(OwnerPortalService);
  dashboard$ = this.portal.dashboard$;
  readonly MONTHS = MONTHS;
  statusLabel = ownerPaymentStatusLabel;
  statusSeverity = ownerPaymentStatusSeverity;

  periodLabel(payment: OwnerPayment): string {
    const suffix = payment.periodType === 'EXTRAORDINARY' ? ` · ${payment.periodConcept || 'Extraordinaria'}` : '';
    return `${MONTHS[payment.month] || payment.month} ${payment.year}${suffix}`;
  }
}
