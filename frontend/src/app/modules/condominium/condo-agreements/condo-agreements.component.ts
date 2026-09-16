import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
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
import { CondoOwner, PaymentAgreement, PaymentAgreementEligiblePeriod, PaymentAgreementInstallment } from '../../../shared/models/models';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-condo-agreements', standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, DialogModule, DropdownModule, InputNumberModule, InputTextModule, InputTextareaModule, TableModule, TabViewModule, TagModule, ToastModule],
  providers: [MessageService], templateUrl: './condo-agreements.component.html', styleUrl: './condo-agreements.component.css',
})
export class CondoAgreementsComponent implements OnInit {
  private svc = inject(CondominiumService);
  private auth = inject(AuthService);
  private toast = inject(MessageService);
  agreements: PaymentAgreement[] = [];
  owners: CondoOwner[] = [];
  eligiblePeriods: PaymentAgreementEligiblePeriod[] = [];
  selectedPeriodIds: string[] = [];
  selectedOwnerId = '';
  visible = false;
  detailVisible = false;
  loading = false;
  loadingDetail = false;
  saving = false;
  wizardStep = 0;
  planType: 'MONTHLY' | 'CUSTOM' = 'MONTHLY';
  monthlyCount = 1;
  notarizedAt = new Date().toISOString().slice(0, 10);
  notaryReference = '';
  notes = '';
  installments: PaymentAgreementInstallment[] = [];
  detailAgreement: PaymentAgreement | null = null;

  ngOnInit() { this.load(); }
  get canCreate() { return this.auth.hasPermission('condo_agreements.create'); }
  get ownerOptions() { return this.owners.map(o => ({ label: `${o.apartmentNumber} — ${o.fullName}`, value: o.id })); }
  get selectedPeriods() { return this.eligiblePeriods.filter(p => this.selectedPeriodIds.includes(p.paymentId)); }
  get selectedPeriodCount() { return this.selectedPeriodIds.length; }
  get eligiblePeriodCount() { return this.eligiblePeriods.length; }
  get selectedTotal() { return this.selectedPeriods.reduce((sum, period) => sum + Number(period.pendingAmount), 0); }
  get installmentsTotal() { return this.installments.reduce((sum, item) => sum + Number(item.amount || 0), 0); }
  get installmentDifference() { return this.round(this.selectedTotal - this.installmentsTotal); }
  get installmentDifferenceAbs() { return Math.abs(this.installmentDifference); }
  get totalMatches() { return Math.abs(this.selectedTotal - this.installmentsTotal) < .01; }
  get monthlyEven() { return this.planType !== 'MONTHLY' || Math.round(this.selectedTotal * 100) % this.monthlyCount === 0; }
  get canGoToPeriods() { return !!this.selectedOwnerId && this.eligiblePeriods.length > 0; }
  get canGoToSchedule() { return this.selectedPeriodIds.length > 0 && this.selectedTotal > 0; }
  get canCreateAgreement() { return !!this.selectedOwnerId && !!this.selectedPeriodIds.length && this.totalMatches && this.monthlyEven && !!this.installments.length; }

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
    this.detailAgreement = agreement;
    this.svc.getAgreement(agreement.id).subscribe({
      next: detail => { this.detailAgreement = detail; this.loadingDetail = false; },
      error: err => {
        this.loadingDetail = false;
        this.toast.add({ severity: 'error', summary: 'No se pudo cargar el convenio', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }
  openCreate() {
    this.selectedOwnerId = ''; this.eligiblePeriods = []; this.selectedPeriodIds = [];
    this.planType = 'MONTHLY'; this.monthlyCount = 1; this.notarizedAt = new Date().toISOString().slice(0, 10);
    this.notaryReference = ''; this.notes = ''; this.installments = []; this.wizardStep = 0; this.visible = true;
  }
  onOwnerChange() {
    this.eligiblePeriods = []; this.selectedPeriodIds = []; this.installments = [];
    if (!this.selectedOwnerId) return;
    this.svc.getAgreementEligiblePeriods(this.selectedOwnerId).subscribe({
      next: periods => { this.eligiblePeriods = periods; this.selectedPeriodIds = periods.map(p => p.paymentId); this.rebuildMonthly(); },
      error: err => this.toast.add({ severity: 'error', summary: 'No se pudo consultar la cartera', detail: err.error?.message || 'Intenta nuevamente.' }),
    });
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
    if (!this.selectedTotal || !this.monthlyCount) { this.installments = []; return; }
    const amount = this.round(this.selectedTotal / this.monthlyCount);
    const initial = new Date(`${firstDueDate}T12:00:00`);
    this.installments = Array.from({ length: this.monthlyCount }, (_, index) => {
      const due = new Date(initial); due.setMonth(due.getMonth() + index);
      return { dueDate: due.toISOString().slice(0, 10), amount };
    });
  }
  onInstallmentDueDateChange(index: number) {
    if (this.planType !== 'MONTHLY' || index !== 0 || !this.installments[0]?.dueDate) return;
    this.rebuildMonthly();
  }
  addInstallment() { this.installments = [...this.installments, { dueDate: this.notarizedAt, amount: 0 }]; }
  removeInstallment(index: number) { this.installments = this.installments.filter((_, i) => i !== index); }
  setMonthly() { this.planType = 'MONTHLY'; this.rebuildMonthly(); }
  setCustom() { this.planType = 'CUSTOM'; if (!this.installments.length) this.installments = [{ dueDate: this.notarizedAt, amount: this.round(this.selectedTotal) }]; }
  previousStep() { this.wizardStep = Math.max(0, this.wizardStep - 1); }
  nextStep() {
    if (this.wizardStep === 0 && !this.canGoToPeriods) {
      this.toast.add({ severity: 'warn', summary: 'Seleccione propietario', detail: 'El propietario debe tener períodos en mora disponibles para crear un convenio.' });
      return;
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
    if (!this.canCreateAgreement) return;
    if (this.planType === 'MONTHLY' && this.installments.some(i => Math.abs(Number(i.amount) - Number(this.installments[0].amount)) > .01)) {
      this.toast.add({ severity: 'warn', summary: 'Cuotas mensuales', detail: 'Todas las cuotas deben tener el mismo valor.' }); return;
    }
    this.saving = true;
    this.svc.createAgreement({ ownerId: this.selectedOwnerId, paymentPlanType: this.planType, periodIds: this.selectedPeriodIds,
      installments: this.installments.map(i => ({ dueDate: i.dueDate, amount: Number(i.amount) })), notarizedAt: this.notarizedAt,
      notaryReference: this.notaryReference || null, notes: this.notes || null }).subscribe({
        next: created => { this.saving = false; this.visible = false; this.toast.add({ severity: 'success', summary: 'Convenio creado', detail: `${created.agreementNumber}: la cartera fue liquidada legalmente.` }); this.load(); },
        error: err => { this.saving = false; this.toast.add({ severity: 'error', summary: 'No se creó el convenio', detail: err.error?.message || 'Revisa la información.' }); },
      });
  }
  statusSeverity(status: string): 'success' | 'danger' | 'warning' | 'info' { return status === 'COMPLETED' ? 'success' : status === 'CANCELLED' ? 'danger' : 'info'; }
  installmentSeverity(status?: string): 'success' | 'danger' | 'warning' | 'info' { return status === 'PAID' ? 'success' : status === 'OVERDUE' ? 'danger' : status === 'PARTIAL' ? 'warning' : 'info'; }
  installmentLabel(status?: string) { return status === 'PAID' ? 'Pagada' : status === 'OVERDUE' ? 'Vencida' : status === 'PARTIAL' ? 'Parcial' : 'Pendiente'; }
  monthLabel(period: PaymentAgreementEligiblePeriod) { return `${MONTHS[period.month]} ${period.year}`; }
  agreementPeriodLabel(period: { month: number; year: number; periodConcept?: string }) { return period.periodConcept || `${MONTHS[period.month]} ${period.year}`; }
  private round(value: number) { return Math.round(value * 100) / 100; }
}
