import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { InputTextModule } from 'primeng/inputtext';
import { TagModule } from 'primeng/tag';
import { TableModule } from 'primeng/table';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { ConfirmationService, MessageService } from 'primeng/api';
import { forkJoin } from 'rxjs';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { BillingDataPayload, CondoConfig, CondoExpensePeriod, OwnerPaymentRequest } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { BillingDataSectionComponent } from '../../../shared/components/billing-data-section/billing-data-section.component';

const MONTHS = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
type RequestStatusFilter = 'PENDING' | 'APPROVED' | 'REJECTED' | null;
type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

@Component({
  selector: 'app-condo-payment-requests',
  standalone: true,
  imports: [
    CommonModule, FormsModule, RouterModule,
    ButtonModule, ConfirmDialogModule, DialogModule, DropdownModule,
    InputTextareaModule, InputTextModule, TagModule, TableModule, ToastModule, TooltipModule, BillingDataSectionComponent,
  ],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-payment-requests.component.html',
  styleUrl: './condo-payment-requests.component.css',
})
export class CondoPaymentRequestsComponent implements OnInit {
  private svc = inject(CondominiumService);
  private msg = inject(MessageService);
  private confirm = inject(ConfirmationService);
  private sanitizer = inject(DomSanitizer);

  config: CondoConfig | null = null;
  periods: CondoExpensePeriod[] = [];
  requests: OwnerPaymentRequest[] = [];
  loading = false;
  reviewingRequestId: string | null = null;

  statusFilter: RequestStatusFilter = 'PENDING';
  periodFilter: string | null = null;

  showProofPreview = false;
  proofPreviewUrl = '';
  proofPreviewResource: SafeResourceUrl | null = null;
  selectedProofRequest: OwnerPaymentRequest | null = null;
  selectedRequestForBilling: OwnerPaymentRequest | null = null;
  requestBillingData: BillingDataPayload | undefined;
  requestBillingValid = true;
  showRequestBillingDialog = false;

  statusOptions: { label: string; value: RequestStatusFilter }[] = [
    { label: 'Pendientes', value: 'PENDING' },
    { label: 'Aprobadas', value: 'APPROVED' },
    { label: 'Rechazadas', value: 'REJECTED' },
    { label: 'Todas', value: null },
  ];

  ngOnInit() {
    this.loadInitialData();
  }

  get unitLabelShort(): string {
    return terminologyFromConfig(this.config).unitLabelShort;
  }

  get periodOptions() {
    return [
      { label: 'Todos los períodos', value: null },
      ...this.periods.map(period => ({ label: this.periodLabel(period), value: period.id })),
    ];
  }

  get pendingCount(): number {
    return this.requests.filter(request => request.status === 'PENDING').length;
  }

  get totalAmount(): number {
    return this.requests.reduce((sum, request) => sum + Number(request.amount || 0), 0);
  }

  get moraAmount(): number {
    return this.requests.reduce((sum, request) => sum + Number(request.currentMoraAmount || 0), 0);
  }

  unitDisplay(value?: string | number | null, short = true): string {
    return unitDisplay(value, this.config, short);
  }

  loadInitialData() {
    this.loading = true;
    forkJoin({
      config: this.svc.getConfig(),
      periods: this.svc.getPeriods(),
      requests: this.svc.getPaymentRequests(this.buildFilters()),
    }).subscribe({
      next: ({ config, periods, requests }) => {
        this.config = config;
        this.periods = [...periods].sort((first, second) =>
          second.year - first.year || second.month - first.month,
        );
        this.requests = requests;
        this.loading = false;
      },
      error: err => {
        this.loading = false;
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron cargar las solicitudes',
          detail: err.error?.message || 'Intenta nuevamente.',
        });
      },
    });
  }

  loadRequests() {
    this.loading = true;
    this.svc.getPaymentRequests(this.buildFilters()).subscribe({
      next: requests => {
        this.requests = requests;
        this.loading = false;
      },
      error: err => {
        this.loading = false;
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron cargar las solicitudes',
          detail: err.error?.message || 'Intenta nuevamente.',
        });
      },
    });
  }

  private buildFilters() {
    return {
      status: this.statusFilter || undefined,
      periodId: this.periodFilter || undefined,
    };
  }

  monthName(month?: number): string {
    return month ? MONTHS[month - 1] || '' : '';
  }

  periodLabel(period: CondoExpensePeriod): string {
    return `${this.monthName(period.month)} ${period.year}`;
  }

  requestPeriodLabel(request: OwnerPaymentRequest): string {
    return request.month && request.year ? `${this.monthName(request.month)} ${request.year}` : '-';
  }

  requestStatusLabel(status: OwnerPaymentRequest['status']): string {
    const labels: Record<OwnerPaymentRequest['status'], string> = {
      PENDING: 'Pendiente',
      APPROVED: 'Aprobada',
      REJECTED: 'Rechazada',
    };
    return labels[status] || status;
  }

  requestStatusSeverity(status: OwnerPaymentRequest['status']): TagSeverity {
    const severities: Record<OwnerPaymentRequest['status'], TagSeverity> = {
      PENDING: 'warning',
      APPROVED: 'success',
      REJECTED: 'danger',
    };
    return severities[status] || 'secondary';
  }

  moraToApply(request: OwnerPaymentRequest): number {
    const requestedMoraAmount = Number(request.amountForMora || 0);
    if (requestedMoraAmount > 0) return requestedMoraAmount;
    return Math.min(Number(request.amount || 0), Number(request.currentMoraAmount || 0));
  }

  periodAmountToApply(request: OwnerPaymentRequest): number {
    return Math.max(0, Number(request.amount || 0) - this.moraToApply(request));
  }

  hasMoraApplication(request: OwnerPaymentRequest): boolean {
    return Number(request.currentMoraAmount || 0) > 0 && this.moraToApply(request) > 0;
  }

  openProofPreview(request: OwnerPaymentRequest) {
    this.selectedProofRequest = request;
    this.proofPreviewUrl = request.proofUrl;
    this.proofPreviewResource = this.sanitizer.bypassSecurityTrustResourceUrl(request.proofUrl);
    this.showProofPreview = true;
  }

  closeProofPreview() {
    this.showProofPreview = false;
    this.selectedProofRequest = null;
    this.proofPreviewUrl = '';
    this.proofPreviewResource = null;
  }

  isPdfProof(): boolean {
    return /\.pdf(?:$|[?#])/i.test(this.proofPreviewUrl) || /\/raw\/upload\//i.test(this.proofPreviewUrl);
  }

  reviewRequest(request: OwnerPaymentRequest, status: 'APPROVED' | 'REJECTED') {
    if (request.status !== 'PENDING' || this.reviewingRequestId) return;
    const approving = status === 'APPROVED';
    if (approving) {
      this.selectedRequestForBilling = request;
      this.requestBillingData = undefined;
      this.requestBillingValid = true;
      this.showRequestBillingDialog = true;
      return;
    }
    this.confirmReview(request, status);
  }

  onRequestBillingDataChange(data: BillingDataPayload) {
    this.requestBillingData = data;
  }

  confirmRequestApproval() {
    if (!this.selectedRequestForBilling || !this.requestBillingValid) return;
    const request = this.selectedRequestForBilling;
    this.showRequestBillingDialog = false;
    this.confirmReview(request, 'APPROVED', this.requestBillingData);
  }

  private confirmReview(request: OwnerPaymentRequest, status: 'APPROVED' | 'REJECTED', billingData?: BillingDataPayload) {
    if (request.status !== 'PENDING' || this.reviewingRequestId) return;
    const approving = status === 'APPROVED';
    const moraMessage = approving && this.hasMoraApplication(request)
      ? ` Se aplicará primero $${this.moraToApply(request).toFixed(2)} a mora y luego $${this.periodAmountToApply(request).toFixed(2)} al período.`
      : '';
    this.confirm.confirm({
      header: approving ? 'Aprobar solicitud' : 'Rechazar solicitud',
      message: approving
        ? `Se registrará el pago de $${Number(request.amount || 0).toFixed(2)} para ${this.unitDisplay(request.unitNumber)} - ${request.ownerName}.${moraMessage} ¿Confirmas que el monto fue recibido?`
        : `La solicitud de ${this.unitDisplay(request.unitNumber)} - ${request.ownerName} quedará rechazada. ¿Continuar?`,
      icon: approving ? 'pi pi-check-circle' : 'pi pi-times-circle',
      acceptLabel: approving ? 'Aprobar y registrar' : 'Rechazar',
      rejectLabel: 'Cancelar',
      accept: () => {
        this.reviewingRequestId = request.id;
        this.svc.reviewPaymentRequest(request.id, { status, billingData }).subscribe({
          next: () => {
            this.msg.add({
              severity: approving ? 'success' : 'info',
              summary: approving ? 'Pago registrado' : 'Solicitud rechazada',
              detail: approving
                ? 'La solicitud fue aprobada y aplicada al saldo correspondiente.'
                : 'El comprobante quedó marcado como rechazado.',
            });
            this.reviewingRequestId = null;
            if (this.selectedProofRequest?.id === request.id) this.showProofPreview = false;
            this.loadRequests();
          },
          error: err => {
            this.reviewingRequestId = null;
            this.msg.add({
              severity: 'error',
              summary: 'No se pudo revisar',
              detail: err.error?.message || 'Intenta nuevamente.',
            });
          },
        });
      },
    });
  }
}
