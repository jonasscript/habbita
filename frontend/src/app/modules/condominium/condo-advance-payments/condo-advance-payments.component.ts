import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { AuthService } from '../../../core/services/auth.service';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { CondoOwner, DiscountConfiguration, DiscountConfigurationDiscountType, DiscountConfigurationOwnerContext } from '../../../shared/models/models';

@Component({
  selector: 'app-condo-discount-configurations', standalone: true,
  imports: [CommonModule, FormsModule, ButtonModule, DialogModule, DropdownModule, InputNumberModule, InputTextareaModule, TableModule, TagModule, ToastModule],
  providers: [MessageService], templateUrl: './condo-advance-payments.component.html', styleUrl: './condo-advance-payments.component.css',
})
export class CondoAdvancePaymentsComponent implements OnInit {
  private svc = inject(CondominiumService); private auth = inject(AuthService); private msg = inject(MessageService);
  readonly permissions = {
    create: 'condo_discount_configurations.create', createLegacy: 'condo_advance_payments.create',
    detail: 'condo_discount_configurations.detail', detailLegacy: 'condo_advance_payments.detail',
  };
  owners: CondoOwner[] = []; configurations: DiscountConfiguration[] = []; selectedOwnerId = '';
  context: DiscountConfigurationOwnerContext | null = null;
  loading = false; saving = false; wizardStep = 1; showCreate = false; showDetail = false; balanceValidationAttempted = false; selectedDetail: DiscountConfiguration | null = null;
  periods = 1; baseAmount: number | null = null; discountType: DiscountConfigurationDiscountType = 'NONE'; discountValue: number | null = null; notes = '';
  readonly discounts = [{ label: 'Sin descuento', value: 'NONE' }, { label: 'Porcentaje', value: 'PERCENTAGE' }, { label: 'Monto fijo', value: 'FIXED' }];

  ngOnInit() {
    // El selector de configuración debe permitir localizar cualquier
    // propietario, incluso si su ficha está inactiva.
    this.svc.getOwners(false).subscribe({ next: r => this.owners = r.owners, error: () => this.notify('error', 'No se pudieron cargar los propietarios') });
    this.loadConfigurations();
  }
  get ownerOptions() { return this.owners.map(o => ({ label: `${o.apartmentNumber} - ${o.fullName}`, value: o.id })); }
  get canCreate() { return this.auth.hasPermission(this.permissions.create) || this.auth.hasPermission(this.permissions.createLegacy); }
  get canDetail() { return this.auth.hasPermission(this.permissions.detail) || this.auth.hasPermission(this.permissions.detailLegacy); }
  get isFixed() { return this.context?.billingMode === 'FIXED_FEE'; }
  get calculatedBase() { return this.isFixed ? this.money((this.context?.fixedFeeValue || 0) * this.periods) : this.money(this.baseAmount || 0); }
  get discountTotal() { const base = this.calculatedBase; const value = Number(this.discountValue || 0); return this.discountType === 'PERCENTAGE' ? this.money(base * value / 100) : this.discountType === 'FIXED' ? this.money(value) : 0; }
  get reservedAmount() { return this.money(this.calculatedBase - this.discountTotal); }
  get blockedReason() {
    if (!this.context) return '';
    if (this.context.hasMora) return 'El propietario tiene valores en mora y no puede configurar descuentos.';
    if (this.context.hasActiveAgreement) return 'El propietario posee un convenio de pago vigente y no puede configurar descuentos.';
    return '';
  }
  get balanceError() { return this.context && this.reservedAmount > 0 && this.context.availableBalance + .01 < this.reservedAmount ? 'El saldo a favor disponible no cubre el total que se debe reservar.' : ''; }
  get formValid() { return !!this.context && !this.blockedReason && this.periods > 0 && this.calculatedBase > 0 && this.discountTotal >= 0 && this.discountTotal <= this.calculatedBase && (this.discountType !== 'PERCENTAGE' || Number(this.discountValue || 0) <= 100); }
  get valid() { return this.formValid && !this.balanceError; }
  onOwnerChange() {
    this.context = null; this.resetForm(); if (!this.selectedOwnerId) return; this.loading = true;
    this.svc.getDiscountConfigurationOwnerContext(this.selectedOwnerId).subscribe({ next: context => { this.context = context; this.loading = false; }, error: error => { this.loading = false; this.notify('error', error?.error?.message || 'No se pudo consultar el propietario'); } });
  }
  openCreate() { this.selectedOwnerId = ''; this.context = null; this.resetForm(); this.showCreate = true; }
  closeCreate() { if (!this.saving) this.showCreate = false; }
  resetForm() { this.wizardStep = 1; this.balanceValidationAttempted = false; this.periods = 1; this.baseAmount = null; this.discountType = 'NONE'; this.discountValue = null; this.notes = ''; }
  previousStep() { this.wizardStep = Math.max(1, this.wizardStep - 1); }
  nextStep() {
    if (!this.formValid) return;
    if (this.balanceError) {
      this.balanceValidationAttempted = true;
      this.notify('error', this.balanceError);
      return;
    }
    this.wizardStep = 2;
  }
  save() {
    if (!this.context || !this.valid) return; this.saving = true;
    this.svc.createDiscountConfiguration({ ownerId: this.context.owner.id, periods: this.periods, baseAmount: this.isFixed ? this.calculatedBase : this.baseAmount || undefined, discountType: this.discountType, discountValue: this.discountValue || 0, notes: this.notes || undefined }).subscribe({
      next: item => { this.saving = false; this.configurations = [item, ...this.configurations]; this.showCreate = false; this.resetForm(); this.notify('success', 'Configuración guardada y saldo reservado'); },
      error: error => { this.saving = false; this.notify('error', error?.error?.message || 'No se pudo guardar la configuración'); },
    });
  }
  detail(item: DiscountConfiguration) { this.svc.getDiscountConfiguration(item.id).subscribe({ next: value => { this.selectedDetail = value; this.showDetail = true; }, error: () => this.notify('error', 'No se pudo consultar el detalle') }); }
  statusLabel(status: string) { return ({ ACTIVE: 'Activa', PARTIALLY_USED: 'Parcialmente aplicada', CONSUMED: 'Consumida', CANCELLED: 'Anulada' } as Record<string, string>)[status] || status; }
  severity(status: string): 'success' | 'info' | 'warning' | 'danger' { return status === 'CONSUMED' ? 'success' : status === 'ACTIVE' ? 'info' : status === 'PARTIALLY_USED' ? 'warning' : 'danger'; }
  shortOwnerName(fullName?: string | null) {
    const names = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    return names.length > 1 ? `${names[0]} ${names[names.length - 1]}` : names[0] || '—';
  }
  private loadConfigurations() { this.loading = true; this.svc.getDiscountConfigurations().subscribe({ next: rows => { this.configurations = rows; this.loading = false; }, error: () => { this.loading = false; this.notify('error', 'No se pudieron cargar las configuraciones'); } }); }
  private money(value: number) { return Math.round((Number(value) + Number.EPSILON) * 100) / 100; }
  private notify(severity: 'success' | 'error', detail: string) { this.msg.add({ severity, summary: severity === 'success' ? 'Listo' : 'Atención', detail }); }
}
