import { Component, ElementRef, inject, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { TableModule } from 'primeng/table';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { InputNumberModule } from 'primeng/inputnumber';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { DropdownModule } from 'primeng/dropdown';
import { PaginatorModule } from 'primeng/paginator';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { ConfirmationService, MessageService } from 'primeng/api';
import { ToastModule } from 'primeng/toast';
import { AuthService } from '../../../core/services/auth.service';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { CondoConfig, CondoOwner, CondoOwnerPaymentHistoryReport, CondoOwnerPaymentHistoryRow } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

const MONTHS = ['Enero','Febrero','Marzo','Abril','Mayo','Junio',
  'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

const EMPTY_HISTORY_REPORT: CondoOwnerPaymentHistoryReport = {
  rows: [],
  summary: {
    totalCharged: 0,
    totalPaid: 0,
    totalPending: 0,
    totalAppliedToMora: 0,
    currentMora: 0,
  },
};

@Component({
  selector: 'app-condo-owners',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, TableModule, ButtonModule, DialogModule,
    InputTextModule, InputNumberModule, TagModule, TooltipModule, DropdownModule, PaginatorModule, ConfirmDialogModule,
    ToastModule, HasPermissionDirective],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-owners.component.html',
  styleUrl: './condo-owners.component.css',
})
export class CondoOwnersComponent implements OnInit {
  private svc = inject(CondominiumService);
  private fb = inject(FormBuilder);
  private msg = inject(MessageService);
  private confirm = inject(ConfirmationService);
  private auth = inject(AuthService);

  readonly ownerPermissions = {
    view: 'condo_owners.view',
    create: 'condo_owners.create',
    update: 'condo_owners.update',
    delete: 'condo_owners.delete',
    import: 'condo_owners.import',
    viewReport: 'condo_reports.view',
    downloadReport: 'condo_reports.download_pdf',
    manageMora: 'condo_morosidad.manage_mora',
  } as const;

  owners: CondoOwner[] = [];
  config: CondoConfig | null = null;
  totalPct = 0;
  loading = false;
  saving = false;
  importing = false;
  searched = false;
  searchTerm = '';
  totalOwners = 0;
  currentPage = 1;
  readonly pageSize = 20;

  showDialog = false;
  showMoraDialog = false;
  showImportResult = false;
  showHistoryReport = false;
  loadingHistoryReport = false;
  editingOwner: CondoOwner | null = null;
  moraOwner: CondoOwner | null = null;
  moraOperation: 'ADD' | 'SUBTRACT' | 'SET' = 'SUBTRACT';
  moraAmount = 0;
  importResult: { inserted: number; updated: number; errors: { row: number; unit: string; reason: string }[] } | null = null;
  historyReport: CondoOwnerPaymentHistoryReport = EMPTY_HISTORY_REPORT;
  historyOwnerId = '';
  historyDateFrom = '';
  historyDateTo = '';

  form = this.fb.group({
    apartmentNumber: ['', Validators.required],
    unitLabelOverride: [''],
    fullName: ['', Validators.required],
    documentNumber: [''],
    email: ['', Validators.email],
    phone: [''],
    participationPct: [0 as number | null, [Validators.min(0), Validators.max(100)]],
    fixedFeeOverride: [null as number | null, [Validators.min(0)]],
    fixedFeeNotes: [''],
    portalEnabled: [false],
    portalEmail: ['', Validators.email],
    portalPassword: [''],
  });

  get isFixedBilling(): boolean {
    return this.config?.billing_mode === 'FIXED_FEE';
  }

  get unitLabel(): string {
    return terminologyFromConfig(this.config).unitLabel;
  }

  get unitLabelShort(): string {
    return terminologyFromConfig(this.config).unitLabelShort;
  }

  get unitPlaceholder(): string {
    return terminologyFromConfig(this.config).unitPlaceholder;
  }

  unitDisplay(value?: string | number | null, short = true, owner?: CondoOwner | null): string {
    return unitDisplay(value, this.config, short, owner?.unitLabelOverride);
  }

  get historyOwnerOptions() {
    return [
      { id: '', label: 'Todos los propietarios', apartmentNumber: '', fullName: 'Todos los propietarios' },
      ...this.owners.map(owner => ({
        id: owner.id,
        label: `${this.unitDisplay(owner.apartmentNumber, true, owner)} - ${owner.fullName}`,
        apartmentNumber: owner.apartmentNumber,
        fullName: owner.fullName,
      })),
    ];
  }

  get canShowOwnerActions(): boolean {
    return this.canAny([
      this.ownerPermissions.update,
      this.ownerPermissions.delete,
      this.ownerPermissions.manageMora,
    ]);
  }

  can(permission: string): boolean {
    return this.auth.hasPermission(permission);
  }

  canAny(permissions: string[]): boolean {
    return permissions.some(permission => this.can(permission));
  }

  ngOnInit() {
    this.auth.refreshProfile().subscribe({
      next: () => this.load(),
      error: () => this.load(),
    });
  }

  load() {
    this.loading = true;
    this.svc.getConfig().subscribe({
      next: config => {
        this.config = config;
        this.loading = false;
      },
      error: () => this.loading = false,
    });
  }

  searchOwners(page = 1) {
    const search = this.searchTerm.trim();
    if (search.length < 2) {
      this.msg.add({ severity: 'info', summary: 'Ingresa al menos 2 caracteres para buscar' });
      return;
    }
    this.loading = true;
    this.svc.getOwners(false, { search, page, limit: this.pageSize }).subscribe({
      next: res => {
        this.owners = [...res.owners].sort((first, second) =>
          first.apartmentNumber.localeCompare(second.apartmentNumber, 'es', { numeric: true, sensitivity: 'base' }),
        );
        this.totalPct = res.totalParticipationPct;
        this.totalOwners = Number(res.total || 0);
        this.currentPage = Number(res.page || page);
        this.searched = true;
        this.loading = false;
      },
      error: err => {
        this.owners = [];
        this.totalOwners = 0;
        this.searched = true;
        this.loading = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo buscar', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  clearSearch() {
    this.searchTerm = '';
    this.owners = [];
    this.totalOwners = 0;
    this.totalPct = 0;
    this.currentPage = 1;
    this.searched = false;
  }

  onOwnersPageChange(event: { page?: number }) {
    this.searchOwners(Number(event.page || 0) + 1);
  }

  private refreshSearch() {
    if (this.searched) this.searchOwners(this.currentPage);
  }

  onImportFile(event: Event) {
    if (!this.can(this.ownerPermissions.import)) return;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    this.importing = true;
    this.svc.importOwners(file).subscribe({
      next: (res: any) => {
        const data = res.data ?? res;
        this.importResult = data;
        this.importing = false;
        this.showImportResult = true;
        input.value = ''; // permite volver a seleccionar el mismo archivo
        this.refreshSearch();
      },
      error: (err: any) => {
        this.msg.add({ severity: 'error', summary: 'Error al importar', detail: err.error?.message || 'Error inesperado' });
        this.importing = false;
        input.value = '';
      },
    });
  }

  openDialog(owner?: CondoOwner) {
    if (owner && !this.can(this.ownerPermissions.update)) return;
    if (!owner && !this.can(this.ownerPermissions.create)) return;
    this.editingOwner = owner ?? null;
    this.form.reset();
    this.form.patchValue({ portalEnabled: false, portalEmail: '', portalPassword: '' });
    if (owner) {
      this.form.patchValue({
        ...owner as any,
        portalEnabled: !!owner.portalEnabled,
        portalEmail: owner.portalEmail || owner.email || '',
        portalPassword: '',
      });
    }
    this.showDialog = true;
  }

  save() {
    if (this.editingOwner && !this.can(this.ownerPermissions.update)) return;
    if (!this.editingOwner && !this.can(this.ownerPermissions.create)) return;
    if (this.form.invalid) return;
    this.saving = true;
    const data = {
      ...this.form.value,
      documentNumber: this.form.value.documentNumber || null,
      unitLabelOverride: this.form.value.unitLabelOverride?.trim() || null,
      email: this.form.value.email || undefined,
      phone: this.form.value.phone || null,
      participationPct: Number(this.form.value.participationPct || 0),
      fixedFeeOverride: this.form.value.fixedFeeOverride ?? null,
      fixedFeeNotes: this.form.value.fixedFeeNotes || null,
      portalEnabled: !!this.form.value.portalEnabled,
      portalEmail: this.form.value.portalEmail || undefined,
      portalPassword: this.form.value.portalPassword || undefined,
    } as any;
    const obs = this.editingOwner
      ? this.svc.updateOwner(this.editingOwner.id, data)
      : this.svc.createOwner(data);

    obs.subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Éxito', detail: this.editingOwner ? 'Actualizado' : 'Co-propietario creado' });
        this.showDialog = false;
        this.saving = false;
        this.refreshSearch();
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'Error al guardar' });
        this.saving = false;
      },
    });
  }

  toggleOwner(owner: CondoOwner) {
    if (!this.can(this.ownerPermissions.update)) return;
    this.svc.toggleOwner(owner.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'info', summary: 'Estado actualizado', detail: '' });
        this.refreshSearch();
      },
    });
  }

  confirmDeleteOwner(owner: CondoOwner) {
    if (!this.can(this.ownerPermissions.delete)) return;
    this.confirm.confirm({
      header: 'Eliminar propietario',
      message: `¿Eliminar a <strong>${owner.fullName}</strong> (${this.unitDisplay(owner.apartmentNumber, true, owner)})? Esta acción no se puede deshacer.`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'Eliminar',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-danger',
      accept: () => this.deleteOwner(owner),
    });
  }

  private deleteOwner(owner: CondoOwner) {
    this.svc.deleteOwner(owner.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Propietario eliminado', detail: '' });
        this.refreshSearch();
      },
      error: (err) => this.msg.add({
        severity: 'error',
        summary: 'No se pudo eliminar',
        detail: err.error?.message || 'El propietario puede tener movimientos relacionados.',
      }),
    });
  }

  openMoraDialog(owner: CondoOwner) {
    if (!this.can(this.ownerPermissions.manageMora)) return;
    this.moraOwner = owner;
    this.moraAmount = 0;
    this.moraOperation = 'SUBTRACT';
    this.showMoraDialog = true;
  }

  applyMora() {
    if (!this.can(this.ownerPermissions.manageMora)) return;
    if (!this.moraOwner) return;
    this.saving = true;
    this.svc.adjustMora(this.moraOwner.id, this.moraAmount, this.moraOperation).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Mora actualizada', detail: '' });
        this.showMoraDialog = false;
        this.saving = false;
        this.refreshSearch();
      },
      error: () => this.saving = false,
    });
  }

  openHistoryReport() {
    if (!this.can(this.ownerPermissions.viewReport)) return;
    this.showHistoryReport = true;
    this.loadHistoryReport();
  }

  loadHistoryReport() {
    if (!this.can(this.ownerPermissions.viewReport)) return;
    this.loadingHistoryReport = true;
    this.svc.getOwnerPaymentHistoryReport({
      ownerId: this.historyOwnerId || undefined,
      dateFrom: this.historyDateFrom || undefined,
      dateTo: this.historyDateTo || undefined,
    }).subscribe({
      next: (report) => {
        this.historyReport = report;
        this.loadingHistoryReport = false;
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'No se generó el reporte', detail: err.error?.message || 'Intenta nuevamente' });
        this.loadingHistoryReport = false;
      },
    });
  }

  downloadHistoryCsv() {
    if (!this.can(this.ownerPermissions.downloadReport)) return;
    const rows = this.historyReport.rows;
    if (!rows.length) return;
    const headers = [
      'Fecha', this.unitLabel, 'Propietario', 'Concepto', 'Periodo', 'Estado',
      'Movimiento', 'Cargo', 'Pago total', 'Aplicado al periodo', 'Aplicado a mora',
      'Pendiente/Mora', 'Notas', 'Comprobante',
    ];
    const csvRows = rows.map(row => [
      this.formatDate(row.movementDate),
      row.apartmentNumber,
      row.ownerName,
      this.historyConceptLabel(row),
      this.historyPeriodLabel(row),
      row.status ? this.paymentStatusLabel(row.status) : '',
      this.signedMoneyValue(row),
      this.moneyValue(row.chargedAmount),
      this.moneyValue(row.paidAmount),
      this.moneyValue(row.amountForPeriod),
      this.moneyValue(row.amountForMora || row.moraPaymentAmount),
      this.moneyValue(row.pendingAmount),
      row.notes || '',
      row.proofUrl || '',
    ]);
    const csv = [headers, ...csvRows]
      .map(row => row.map(value => this.csvCell(value)).join(','))
      .join('\n');
    const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `historial-pagos-moras-${this.historyOwnerId ? this.selectedHistoryOwnerLabel() : 'todos'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  historyMovementLabel(type: CondoOwnerPaymentHistoryRow['movementType']): string {
    const labels: Record<CondoOwnerPaymentHistoryRow['movementType'], string> = {
      ALIQUOT_CHARGE: 'Alícuota emitida',
      PAYMENT: 'Pago registrado',
      DIRECT_MORA_PAYMENT: 'Abono directo a mora',
      OVERDUE_BALANCE: 'Alícuota emitida en mora',
    };
    return labels[type] ?? type;
  }

  historyConceptLabel(row: CondoOwnerPaymentHistoryRow): string {
    if (row.movementType === 'ALIQUOT_CHARGE' && row.status === 'OVERDUE') {
      return 'Alícuota emitida en mora';
    }
    return this.historyMovementLabel(row.movementType);
  }

  historyMovementHint(row: CondoOwnerPaymentHistoryRow): string {
    if (row.movementType === 'ALIQUOT_CHARGE' && row.status === 'OVERDUE') {
      return `Saldo acumulado pendiente después del cargo: ${this.currencyText(row.pendingAmount)}.`;
    }
    if (row.movementType === 'PAYMENT' && row.amountForMora > 0 && row.amountForPeriod > 0) return 'Pago dividido entre mora y período.';
    if (row.movementType === 'PAYMENT' && row.amountForMora > 0) return 'Pago aplicado a mora acumulada.';
    if (row.movementType === 'PAYMENT') return 'Pago aplicado al período.';
    if (row.movementType === 'DIRECT_MORA_PAYMENT') return 'Abono registrado directamente contra mora.';
    return 'Cargo mensual emitido al propietario.';
  }

  historyMovementSeverity(row: CondoOwnerPaymentHistoryRow): 'info' | 'success' | 'warning' | 'danger' {
    if (row.movementType === 'PAYMENT' || row.movementType === 'DIRECT_MORA_PAYMENT') return 'success';
    if (row.movementType === 'OVERDUE_BALANCE' || (row.movementType === 'ALIQUOT_CHARGE' && row.status === 'OVERDUE')) return 'warning';
    return 'info';
  }

  historySignedAmount(row: CondoOwnerPaymentHistoryRow): number {
    if (row.movementType === 'ALIQUOT_CHARGE') {
      return -Number(row.chargedAmount || 0);
    }
    if (row.movementType === 'OVERDUE_BALANCE') return -Number(row.pendingAmount || 0);
    return Number(row.paidAmount || 0);
  }

  signedMoney(row: CondoOwnerPaymentHistoryRow): string {
    const amount = this.historySignedAmount(row);
    const abs = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${amount >= 0 ? '+' : '-'}$${abs}`;
  }

  signedMoneyValue(row: CondoOwnerPaymentHistoryRow): string {
    return this.historySignedAmount(row).toFixed(2);
  }

  historyAmountClass(row: CondoOwnerPaymentHistoryRow): string {
    return this.historySignedAmount(row) >= 0 ? 'statement-credit' : 'statement-debit';
  }

  historyRowClass(row: CondoOwnerPaymentHistoryRow): string {
    if (row.movementType === 'OVERDUE_BALANCE' || (row.movementType === 'ALIQUOT_CHARGE' && row.status === 'OVERDUE')) {
      return 'statement-row-overdue';
    }
    if (row.movementType === 'PAYMENT' || row.movementType === 'DIRECT_MORA_PAYMENT') return 'statement-row-credit';
    return 'statement-row-debit';
  }

  historyPeriodLabel(row: CondoOwnerPaymentHistoryRow): string {
    return row.month && row.year ? `${MONTHS[row.month - 1]} ${row.year}` : '—';
  }

  paymentStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      PENDING: 'Pendiente',
      PARTIAL: 'Parcial',
      PAID: 'Pagado',
      OVERDUE: 'Vencido',
    };
    return labels[status] ?? status;
  }

  selectedHistoryOwnerLabel(): string {
    const owner = this.owners.find(o => o.id === this.historyOwnerId);
    return owner ? `${this.unitLabelShort.toLowerCase().replace(/[^a-z0-9]+/gi, '-')}-${owner.apartmentNumber}` : 'todos';
  }

  private moneyValue(value: number | null | undefined): string {
    return Number(value || 0).toFixed(2);
  }

  private currencyText(value: number | null | undefined): string {
    return `$${Math.abs(Number(value || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  private formatDate(value: string): string {
    const [date] = String(value || '').split('T');
    const parts = date.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : date;
  }

  private csvCell(value: unknown): string {
    return `"${String(value ?? '').replace(/"/g, '""')}"`;
  }
}
