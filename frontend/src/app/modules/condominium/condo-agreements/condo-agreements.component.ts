import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { TableModule } from 'primeng/table';
import { TabViewModule } from 'primeng/tabview';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { forkJoin } from 'rxjs';
import { AuthService } from '../../../core/services/auth.service';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { BillingDataPayload, CondoOwner, PaymentAgreement, PaymentAgreementEligiblePeriod, PaymentAgreementInstallment } from '../../../shared/models/models';
import { BillingDataSectionComponent } from '../../../shared/components/billing-data-section/billing-data-section.component';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-condo-agreements', standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, DialogModule, DropdownModule, InputNumberModule, InputTextModule, InputTextareaModule, TableModule, TabViewModule, TagModule, ToastModule, BillingDataSectionComponent],
  providers: [MessageService], templateUrl: './condo-agreements.component.html', styleUrl: './condo-agreements.component.css',
})
export class CondoAgreementsComponent implements OnInit {
  private svc = inject(CondominiumService);
  private auth = inject(AuthService);
  private toast = inject(MessageService);
  private sanitizer = inject(DomSanitizer);
  agreements: PaymentAgreement[] = [];
  owners: CondoOwner[] = [];
  eligiblePeriods: PaymentAgreementEligiblePeriod[] = [];
  selectedPeriodIds: string[] = [];
  selectedOwnerId = '';
  visible = false;
  detailVisible = false;
  notarizedDocumentVisible = false;
  editVisible = false;
  loading = false;
  loadingDetail = false;
  saving = false;
  editing = false;
  applyingBalance = false;
  wizardStep = 0;
  planType: 'MONTHLY' | 'CUSTOM' = 'MONTHLY';
  monthlyCount = 1;
  initialPaymentAmount: number | null = 0;
  showInitialPaymentDialog = false;
  initialPaymentConfigured = false;
  initialPaymentDate = this.todayIso();
  initialPaymentReference = '';
  initialPaymentNotes = '';
  initialPaymentProof: File | null = null;
  initialBillingData: BillingDataPayload | undefined;
  initialBillingValid = true;
  agreementNumber = '';
  notarizedDocument: File | null = null;
  notarizedAt = new Date().toISOString().slice(0, 10);
  notaryReference = '';
  notes = '';
  installments: PaymentAgreementInstallment[] = [];
  detailAgreement: PaymentAgreement | null = null;
  notarizedDocumentUrl: SafeResourceUrl | null = null;
  editAgreement: PaymentAgreement | null = null;
  editAgreementNumber = '';
  editNotarizedDocument: File | null = null;
  showBalanceApplicationDialog = false;
  availableBalance = 0;
  balanceApplicationAmount: number | null = null;

  ngOnInit() { this.load(); }
  get canCreate() { return this.auth.hasPermission('condo_agreements.create'); }
  get balanceApplicationMaximum() {
    return Math.max(0, Math.min(Number(this.availableBalance || 0), Number(this.detailAgreement?.pendingAmount || 0)));
  }
  get canApplyBalance() {
    return this.canCreate && this.detailAgreement?.status === 'ACTIVE' && this.balanceApplicationMaximum > 0.01;
  }
  get agreementBalanceAppliedTotal() {
    return (this.detailAgreement?.balanceApplications || [])
      .reduce((total, application) => total + Number(application.amount || 0), 0);
  }
  get ownerOptions() { return this.owners.map(o => ({ label: `${o.apartmentNumber} — ${o.fullName}`, value: o.id })); }
  get selectedOwner() { return this.owners.find(owner => owner.id === this.selectedOwnerId) || null; }
  get selectedPeriods() { return this.eligiblePeriods.filter(p => this.selectedPeriodIds.includes(p.paymentId)); }
  get selectedPeriodCount() { return this.selectedPeriodIds.length; }
  get eligiblePeriodCount() { return this.eligiblePeriods.length; }
  get totalOverdueDebt() { return this.eligiblePeriods.reduce((sum, period) => sum + Number(period.pendingAmount || 0), 0); }
  get selectedTotal() { return this.selectedPeriods.reduce((sum, period) => sum + Number(period.pendingAmount), 0); }
  get agreementTotal() { return this.round(Math.max(0, this.selectedTotal - Number(this.initialPaymentAmount || 0))); }
  get initialPaymentValid() { return Number(this.initialPaymentAmount || 0) >= 0 && Number(this.initialPaymentAmount || 0) < this.selectedTotal - .01; }
  get initialPaymentError() {
    const amount = Number(this.initialPaymentAmount || 0);
    if (amount <= 0) return '';
    if (amount >= this.selectedTotal - .01) return 'El abono inicial debe ser menor que la mora seleccionada.';
    return '';
  }
  get needsInitialPaymentConfiguration() { return Number(this.initialPaymentAmount || 0) > 0; }
  get installmentsTotal() { return this.installments.reduce((sum, item) => sum + Number(item.amount || 0), 0); }
  get installmentDifference() { return this.round(this.agreementTotal - this.installmentsTotal); }
  get installmentDifferenceAbs() { return Math.abs(this.installmentDifference); }
  get totalMatches() { return Math.abs(this.agreementTotal - this.installmentsTotal) < .01; }
  get hasLegalizationData() { return !!this.agreementNumber.trim() && !!this.notarizedDocument; }
  get canGoToPeriods() { return !!this.selectedOwnerId && this.hasLegalizationData && this.eligiblePeriods.length > 0; }
  get canGoToSchedule() { return this.selectedPeriodIds.length > 0 && this.selectedTotal > 0; }
  get canCreateAgreement() { return !!this.selectedOwnerId && this.hasLegalizationData && !!this.selectedPeriodIds.length && this.initialPaymentValid && this.totalMatches && !!this.installments.length && (!this.needsInitialPaymentConfiguration || this.initialPaymentConfigured); }

  load() {
    this.loading = true;
    forkJoin({ agreements: this.svc.getAgreements(), owners: this.svc.getOwners(true) }).subscribe({
      next: ({ agreements, owners }) => { this.agreements = agreements; this.owners = owners.owners; this.loading = false; },
      error: () => this.loading = false,
    });
  }
  openDetail(agreement: PaymentAgreement) {
    this.detailVisible = true;
    this.loadingDetail = true;
    this.showBalanceApplicationDialog = false;
    this.availableBalance = 0;
    this.balanceApplicationAmount = null;
    this.detailAgreement = agreement;
    this.svc.getAgreement(agreement.id).subscribe({
      next: detail => {
        this.detailAgreement = detail;
        this.loadingDetail = false;
        this.loadAvailableBalance(detail.ownerId);
      },
      error: err => {
        this.loadingDetail = false;
        this.toast.add({ severity: 'error', summary: 'No se pudo cargar el convenio', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }
  openEdit(agreement: PaymentAgreement | null) {
    if (!this.canCreate || !agreement) return;
    this.editAgreement = agreement;
    this.editAgreementNumber = agreement.agreementNumber;
    this.editNotarizedDocument = null;
    this.editVisible = true;
  }
  openNotarizedDocument() {
    const url = this.detailAgreement?.notarizedDocumentUrl;
    if (!url) return;
    try {
      const parsed = new URL(url, window.location.origin);
      const isCloudinary = /(^|\.)cloudinary\.com$/i.test(parsed.hostname);
      const isSameOrigin = parsed.origin === window.location.origin;
      if (!['http:', 'https:'].includes(parsed.protocol) || (!isCloudinary && !isSameOrigin)) {
        throw new Error('Documento no permitido');
      }
      this.notarizedDocumentUrl = this.sanitizer.bypassSecurityTrustResourceUrl(parsed.toString());
      this.notarizedDocumentVisible = true;
    } catch (_) {
      this.toast.add({ severity: 'error', summary: 'Documento no disponible', detail: 'La URL del documento notarizado no es válida.' });
    }
  }
  onEditNotarizedDocumentChange(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] || null;
    if (file && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      this.editNotarizedDocument = null;
      input.value = '';
      this.toast.add({ severity: 'warn', summary: 'Archivo no válido', detail: 'Selecciona el documento notarizado en formato PDF.' });
      return;
    }
    this.editNotarizedDocument = file;
  }
  saveEdit() {
    if (!this.editAgreement || !this.editAgreementNumber.trim() || this.editing) return;
    this.editing = true;
    const agreement = this.editAgreement;
    this.svc.updateAgreement(agreement.id, this.editAgreementNumber.trim(), this.editNotarizedDocument).subscribe({
      next: updated => {
        this.editing = false;
        this.editVisible = false;
        this.toast.add({ severity: 'success', summary: 'Convenio actualizado', detail: 'Se actualizaron únicamente el nombre y el documento notarizado.' });
        this.load();
        if (this.detailVisible && this.detailAgreement?.id === agreement.id) {
          this.openDetail({ ...this.detailAgreement, agreementNumber: updated.agreementNumber, notarizedDocumentUrl: updated.notarizedDocumentUrl });
        }
      },
      error: err => {
        this.editing = false;
        this.toast.add({ severity: 'error', summary: 'No se actualizó el convenio', detail: err.error?.message || 'Revisa la información e intenta nuevamente.' });
      },
    });
  }
  openBalanceApplicationDialog() {
    if (!this.detailAgreement || !this.canCreate) return;
    this.loadAvailableBalance(this.detailAgreement.ownerId, true);
    this.showBalanceApplicationDialog = true;
  }
  applyBalanceToAgreement() {
    if (!this.detailAgreement || !this.canApplyBalance || !this.balanceApplicationAmount || this.applyingBalance) return;
    const amount = Number(this.balanceApplicationAmount);
    if (amount <= 0 || amount > this.balanceApplicationMaximum + .01) {
      this.toast.add({ severity: 'warn', summary: 'Monto no disponible', detail: 'Indica un valor dentro del saldo a favor disponible y del pendiente del convenio.' });
      return;
    }
    const agreementId = this.detailAgreement.id;
    this.applyingBalance = true;
    this.svc.applyAgreementBalance(agreementId, amount).subscribe({
      next: result => {
        this.applyingBalance = false;
        this.showBalanceApplicationDialog = false;
        this.toast.add({ severity: 'success', summary: 'Saldo aplicado', detail: `${result.balanceUsed.toFixed(2)} aplicado al convenio por orden de cuotas.` });
        this.load();
        this.openDetail({ ...this.detailAgreement!, id: agreementId });
      },
      error: err => {
        this.applyingBalance = false;
        this.toast.add({ severity: 'error', summary: 'No se aplicó el saldo', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }
  agreementBalanceAppliedFor(installmentId: string): number {
    return (this.detailAgreement?.balanceApplications || [])
      .filter(application => application.installmentId === installmentId)
      .reduce((total, application) => total + Number(application.amount || 0), 0);
  }
  private loadAvailableBalance(ownerId: string, setSuggestedAmount = false) {
    if (!this.canCreate || !ownerId) return;
    this.svc.getAgreementOwnerContext(ownerId).subscribe({
      next: context => {
        this.availableBalance = Number(context.availableBalance || 0);
        if (setSuggestedAmount) this.balanceApplicationAmount = this.balanceApplicationMaximum || null;
      },
      error: () => { this.availableBalance = 0; },
    });
  }
  openCreate() {
    this.selectedOwnerId = ''; this.eligiblePeriods = []; this.selectedPeriodIds = [];
    this.planType = 'MONTHLY'; this.monthlyCount = 1; this.notarizedAt = new Date().toISOString().slice(0, 10);
    this.agreementNumber = ''; this.notarizedDocument = null; this.notaryReference = ''; this.notes = ''; this.installments = []; this.initialPaymentAmount = 0; this.resetInitialPaymentDraft(); this.wizardStep = 0; this.visible = true;
  }
  onOwnerChange() {
    this.eligiblePeriods = []; this.selectedPeriodIds = []; this.installments = []; this.initialPaymentAmount = 0; this.resetInitialPaymentDraft();
    if (!this.selectedOwnerId) return;
    this.svc.getAgreementEligiblePeriods(this.selectedOwnerId).subscribe({
      next: periods => { this.eligiblePeriods = periods; this.selectedPeriodIds = periods.map(p => p.paymentId); this.rebuildMonthly(); },
      error: err => this.toast.add({ severity: 'error', summary: 'No se pudo consultar la cartera', detail: err.error?.message || 'Intenta nuevamente.' }),
    });
  }
  onNotarizedDocumentChange(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] || null;
    if (file && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      this.notarizedDocument = null;
      input.value = '';
      this.toast.add({ severity: 'warn', summary: 'Archivo no válido', detail: 'Selecciona el documento notarizado en formato PDF.' });
      return;
    }
    this.notarizedDocument = file;
  }
  togglePeriod(paymentId: string, checked: boolean) {
    this.selectedPeriodIds = checked ? [...this.selectedPeriodIds, paymentId] : this.selectedPeriodIds.filter(id => id !== paymentId);
    if (this.planType === 'MONTHLY') this.rebuildMonthly();
  }
  toggleAllPeriods(checked: boolean) {
    this.selectedPeriodIds = checked ? this.eligiblePeriods.map(period => period.paymentId) : [];
    if (this.planType === 'MONTHLY') this.rebuildMonthly();
  }
  rebuildMonthly(firstDueDate = this.installments[0]?.dueDate || this.notarizedAt) {
    if (!this.agreementTotal || !this.monthlyCount) { this.installments = []; return; }
    const totalCents = Math.round(this.agreementTotal * 100);
    const baseCents = Math.floor(totalCents / this.monthlyCount);
    const remainderCents = totalCents % this.monthlyCount;
    const initial = new Date(`${firstDueDate}T12:00:00`);
    this.installments = Array.from({ length: this.monthlyCount }, (_, index) => {
      const due = new Date(initial); due.setMonth(due.getMonth() + index);
      return { dueDate: due.toISOString().slice(0, 10), amount: (baseCents + (index < remainderCents ? 1 : 0)) / 100 };
    });
  }
  onInstallmentDueDateChange(index: number) {
    if (this.planType !== 'MONTHLY' || index !== 0 || !this.installments[0]?.dueDate) return;
    this.rebuildMonthly();
  }
  addInstallment() { this.installments = [...this.installments, { dueDate: this.notarizedAt, amount: 0 }]; }
  removeInstallment(index: number) { this.installments = this.installments.filter((_, i) => i !== index); }
  setMonthly() { this.planType = 'MONTHLY'; this.rebuildMonthly(); }
  setCustom() { this.planType = 'CUSTOM'; if (!this.installments.length) this.installments = [{ dueDate: this.notarizedAt, amount: this.agreementTotal }]; }
  onInitialPaymentChange() {
    this.initialPaymentConfigured = false;
    if (!this.needsInitialPaymentConfiguration) this.resetInitialPaymentDraft();
    if (this.planType === 'MONTHLY') this.rebuildMonthly();
  }
  openInitialPaymentDialog() {
    if (!this.needsInitialPaymentConfiguration || !this.initialPaymentValid) return;
    this.showInitialPaymentDialog = true;
  }
  confirmInitialPaymentDraft() {
    if (!this.initialPaymentDate || !this.initialBillingValid) return;
    this.initialPaymentConfigured = true;
    this.showInitialPaymentDialog = false;
  }
  onInitialPaymentProofSelect(event: Event) {
    const input = event.target as HTMLInputElement;
    this.initialPaymentProof = input.files?.[0] || null;
    input.value = '';
  }
  clearInitialPaymentProof() { this.initialPaymentProof = null; }
  onInitialBillingDataChange(data: BillingDataPayload) { this.initialBillingData = data; }
  private resetInitialPaymentDraft() {
    this.showInitialPaymentDialog = false;
    this.initialPaymentConfigured = false;
    this.initialPaymentDate = this.todayIso();
    this.initialPaymentReference = '';
    this.initialPaymentNotes = '';
    this.initialPaymentProof = null;
    this.initialBillingData = undefined;
    this.initialBillingValid = true;
  }
  previousStep() { this.wizardStep = Math.max(0, this.wizardStep - 1); }
  nextStep() {
    if (this.wizardStep === 0) {
      if (!this.selectedOwnerId) {
        this.toast.add({ severity: 'warn', summary: 'Seleccione propietario', detail: 'Seleccione el propietario del convenio.' });
        return;
      }
      if (!this.agreementNumber.trim()) {
        this.toast.add({ severity: 'warn', summary: 'Código requerido', detail: 'Ingresa el código del convenio notariado.' });
        return;
      }
      if (!this.notarizedDocument) {
        this.toast.add({ severity: 'warn', summary: 'Documento requerido', detail: 'Adjunta el documento notarizado en PDF.' });
        return;
      }
      if (!this.eligiblePeriods.length) {
        this.toast.add({ severity: 'warn', summary: 'Sin mora disponible', detail: 'El propietario no tiene períodos en mora disponibles para crear un convenio.' });
        return;
      }
    }
    if (this.wizardStep === 1 && !this.canGoToSchedule) {
      this.toast.add({ severity: 'warn', summary: 'Seleccione cartera', detail: 'El convenio necesita al menos un período en mora.' });
      return;
    }
    this.wizardStep = Math.min(2, this.wizardStep + 1);
  }
  goToStep(step: number) {
    if (step <= this.wizardStep || (step === 1 && this.canGoToPeriods) || (step === 2 && this.canGoToSchedule)) this.wizardStep = step;
  }
  save() {
    if (!this.canCreateAgreement || !this.notarizedDocument) return;
    this.saving = true;
    this.svc.createAgreement({ ownerId: this.selectedOwnerId, agreementNumber: this.agreementNumber.trim(), paymentPlanType: this.planType, periodIds: this.selectedPeriodIds,
      installments: this.installments.map(i => ({ dueDate: i.dueDate, amount: Number(i.amount) })), notarizedAt: this.notarizedAt,
      initialPaymentAmount: Number(this.initialPaymentAmount || 0), notaryReference: this.notaryReference || null, notes: this.notes || null }, this.notarizedDocument,
      this.needsInitialPaymentConfiguration ? {
        paymentDate: this.initialPaymentDate,
        sourceReference: this.initialPaymentReference || null,
        paymentNotes: this.initialPaymentNotes || null,
        proof: this.initialPaymentProof,
        billingData: this.initialBillingData,
      } : undefined).subscribe({
        next: created => { this.saving = false; this.visible = false; this.toast.add({ severity: 'success', summary: 'Convenio creado', detail: `${created.agreementNumber}: la cartera fue liquidada legalmente.` }); this.load(); },
        error: err => { this.saving = false; this.toast.add({ severity: 'error', summary: 'No se creó el convenio', detail: err.error?.message || 'Revisa la información.' }); },
      });
  }
  statusSeverity(status: string): 'success' | 'danger' | 'warning' | 'info' { return status === 'COMPLETED' ? 'success' : status === 'CANCELLED' ? 'danger' : 'info'; }
  installmentSeverity(status?: string): 'success' | 'danger' | 'warning' | 'info' { return status === 'PAID' ? 'success' : status === 'OVERDUE' ? 'danger' : status === 'PARTIAL' ? 'warning' : 'info'; }
  installmentLabel(status?: string) { return status === 'PAID' ? 'Pagada' : status === 'OVERDUE' ? 'Vencida' : status === 'PARTIAL' ? 'Parcial' : 'Pendiente'; }
  monthLabel(period: PaymentAgreementEligiblePeriod) { return `${MONTHS[period.month]} ${period.year}`; }
  agreementPeriodLabel(period: { month: number; year: number; periodConcept?: string }) { return period.periodConcept || `${MONTHS[period.month]} ${period.year}`; }
  private todayIso() {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values['year']}-${values['month']}-${values['day']}`;
  }
  private round(value: number) { return Math.round(value * 100) / 100; }
}
