import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { TagModule } from 'primeng/tag';
import { OwnerDashboard, OwnerPortalService } from '../owner-portal.service';
import { ownerPaymentStatusLabel, ownerPaymentStatusSeverity } from '../owner-payment-status';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-portal-summary',
  standalone: true,
  imports: [CommonModule, RouterLink, ButtonModule, TagModule],
  templateUrl: './portal-summary.component.html',
  styleUrl: './portal-summary.component.css',
})
export class PortalSummaryComponent {
  private portal = inject(OwnerPortalService);
  dashboard$ = this.portal.dashboard$;
  readonly MONTHS = MONTHS;
  statusLabel = ownerPaymentStatusLabel;
  statusSeverity = ownerPaymentStatusSeverity;

  statusClass(dashboard: OwnerDashboard): string {
    return `status-${dashboard.trafficLight.color || 'gray'}`;
  }

  monthLabel(dashboard: OwnerDashboard): string {
    const p = dashboard.currentPayment;
    const suffix = p?.periodType === 'EXTRAORDINARY' ? ` · ${p.periodConcept || 'Extraordinaria'}` : '';
    return p ? `${MONTHS[p.month]} ${p.year}${suffix}` : 'Sin período';
  }

  totalToPay(dashboard: OwnerDashboard): number {
    return Number(dashboard.currentPayment?.pendingAmount || 0) + Number(dashboard.owner.moraAmount || 0);
  }
}
