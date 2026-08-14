import { Component, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ButtonModule } from 'primeng/button';
import { OwnerDashboard, OwnerPortalService } from '../owner-portal.service';
import { PortalUploadProofComponent } from '../portal-upload-proof/portal-upload-proof.component';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-portal-payments',
  standalone: true,
  imports: [CommonModule, ButtonModule, PortalUploadProofComponent],
  templateUrl: './portal-payments.component.html',
  styleUrl: './portal-payments.component.css',
})
export class PortalPaymentsComponent {
  private portal = inject(OwnerPortalService);
  dashboard$ = this.portal.dashboard$;

  monthLabel(dashboard: OwnerDashboard): string {
    const p = dashboard.currentPayment;
    const suffix = p?.periodType === 'EXTRAORDINARY' ? ` · ${p.periodConcept || 'Extraordinaria'}` : '';
    return p ? `${MONTHS[p.month]} ${p.year}${suffix}` : 'Sin período vigente';
  }

  totalToPay(dashboard: OwnerDashboard): number {
    return Number(dashboard.currentPayment?.pendingAmount || 0) + Number(dashboard.owner.moraAmount || 0);
  }
}
