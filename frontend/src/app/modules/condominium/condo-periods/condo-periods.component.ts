import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router, RouterModule } from '@angular/router';
import { firstValueFrom, forkJoin } from 'rxjs';
import { TableModule } from 'primeng/table';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { InputNumberModule } from 'primeng/inputnumber';
import { DropdownModule } from 'primeng/dropdown';
import { SelectButtonModule } from 'primeng/selectbutton';
import { CheckboxModule } from 'primeng/checkbox';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { SkeletonModule } from 'primeng/skeleton';
import { DividerModule } from 'primeng/divider';
import { MessageService, ConfirmationService } from 'primeng/api';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { AuthService } from '../../../core/services/auth.service';
import { AprovicPendingImportResult, CondominiumService } from '../../../shared/models/condominium.service';
import { AliquotPayment, CondoBillingMode, CondoConfig, CondoExpensePeriod, CondoFixedFeeSource, CondoOwner, CondoPeriodType, ExpenseCategory, ExpenseType, OcrOwnerMatch, OcrScanResult, ProvisionCatalogItem } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

interface PeriodLineItem {
  expenseItemId: string | null;
  name: string;
  category: ExpenseCategory;
  expenseType: ExpenseType;
  amount: number | null;
  selected: boolean;
  isRecurring: boolean;
  isAdHoc: boolean;
}

interface FixedFeeDraftRow {
  ownerId: string;
  apartmentNumber: string;
  fullName: string;
  amount: number;
  source: CondoFixedFeeSource;
  notes?: string | null;
}

type BulkReceiptStatus = 'queued' | 'scanning' | 'ready' | 'error' | 'confirming' | 'confirmed';
interface BulkReceipt {
  file: File;
  status: BulkReceiptStatus;
  scan?: OcrScanResult;
  match?: OcrOwnerMatch;
  amount?: number;
  paymentDate?: string;
  error?: string;
  showManualAssignment?: boolean;
  manualPeriodId?: string;
  manualPeriod?: CondoExpensePeriod;
  manualPaymentId?: string;
  manualMatch?: OcrOwnerMatch;
}

const MONTHS = ['Enero','Febrero','Marzo','Abril','Mayo','Junio',
                'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

@Component({
  selector: 'app-condo-periods',
  standalone: true,
  imports: [
    CommonModule, FormsModule, RouterModule,
    TableModule, ButtonModule, DialogModule, ConfirmDialogModule,
    InputTextModule, InputNumberModule, DropdownModule,
    SelectButtonModule, CheckboxModule, TagModule,
    ToastModule, TooltipModule, SkeletonModule, DividerModule,
    HasPermissionDirective,
  ],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-periods.component.html',
  styleUrl: './condo-periods.component.css',
})
export class CondoPeriodsComponent implements OnInit {
  private svc     = inject(CondominiumService);
  private msg     = inject(MessageService);
  private confirm = inject(ConfirmationService);
  private router  = inject(Router);
  private auth    = inject(AuthService);

  readonly periodPermissions = {
    view: 'condo_periods.view',
    create: 'condo_periods.create',
    update: 'condo_periods.update',
    delete: 'condo_periods.delete',
    generate: 'condo_periods.generate',
    close: 'condo_periods.close',
    reopen: 'condo_periods.reopen',
  } as const;

  readonly paymentPermissions = {
    registerPayment: 'condo_payments.register_payment',
    upload: 'condo_payments.upload',
    scanOcr: 'condo_payments.scan_ocr',
    update: 'condo_payments.update',
    delete: 'condo_payments.delete',
    downloadPdf: 'condo_payments.download_pdf',
    sendEmail: 'condo_payments.send_email',
  } as const;

  periods: CondoExpensePeriod[] = [];
  config: CondoConfig | null = null;
  loading   = false;
  saving    = false;
  deleting  = false;
  importingAprovicPeriods = false;
  importingAprovic = false;
  reopeningPeriodId = '';
  showDialog = false;
  editingPeriod: CondoExpensePeriod | null = null;
  showAprovicImportResult = false;
  aprovicImportResult: AprovicPendingImportResult | null = null;

  // ── Carga masiva de comprobantes ─────────────────────────
  showBulkUpload = false;
  loadingBulkPeriod = false;
  bulkProcessing = false;
  bulkPeriod: CondoExpensePeriod | null = null;
  bulkReceipts: BulkReceipt[] = [];
  manualPeriods: CondoExpensePeriod[] = [];
  loadingManualPeriods = false;

  // ── Dialog state ──────────────────────────────────────────
  selectedMonth = new Date().getMonth() + 1;
  selectedYear  = new Date().getFullYear();
  selectedPeriodType: CondoPeriodType = 'REGULAR';
  lineItems: PeriodLineItem[]  = [];
  adHocItems: PeriodLineItem[] = [];
  loadingItems = false;
  periodNotes  = '';
  defaultFixedFee = 0;
  fixedFeeRows: FixedFeeDraftRow[] = [];
  dialogOwners: CondoOwner[] = [];

  // Provision selection (from catalog, toggled per-period)
  provisionCatalog: ProvisionCatalogItem[] = [];
  provisionItems: (ProvisionCatalogItem & { selected: boolean; customValue: number | null })[] = [];

  get provisionBreakdown(): { id: string; name: string; amount: number }[] {
    const selected = this.provisionItems.filter(p => p.selected);
    const fixedAndVariableTotal = selected.reduce((sum, p) => {
      const ct = p.calc_type as string;
      if (ct === 'FIXED') return sum + p.value;
      if (ct === 'VARIABLE') return sum + Number(p.customValue || 0);
      return sum;
    }, 0);
    const percentageBase = this.grandTotal + fixedAndVariableTotal;

    return selected.map(p => {
      const ct = p.calc_type as string;
      let amount: number;
      if (ct === 'FIXED') { amount = p.value; }
      else if (ct === 'VARIABLE') { amount = Number(p.customValue || 0); }
      else { amount = Math.round(percentageBase * p.value / 100 * 100) / 100; }
      return { id: p.id, name: p.name, amount };
    });
  }
  get totalProvisions():          number { return this.provisionBreakdown.reduce((s, p) => s + p.amount, 0); }
  get grandTotalWithProvisions(): number { return this.grandTotal + this.totalProvisions; }
  provisionAmount(id: string): number {
    return this.provisionBreakdown.find(p => p.id === id)?.amount ?? 0;
  }

  get canShowPeriodActions(): boolean {
    return this.canAny([
      this.periodPermissions.view,
      this.periodPermissions.update,
      this.periodPermissions.delete,
      this.periodPermissions.reopen,
    ]);
  }

  get canEditDialog(): boolean {
    return this.editingPeriod
      ? this.can(this.periodPermissions.update)
      : this.can(this.periodPermissions.create);
  }

  can(permission: string): boolean {
    return this.auth.hasPermission(permission);
  }

  canAny(permissions: string[]): boolean {
    return permissions.some(permission => this.can(permission));
  }

  monthOptions = MONTHS.map((label, i) => ({ label, value: i + 1 }));
  yearOptions = Array.from({ length: 2050 - 1990 + 1 }, (_, i) => {
    const year = 1990 + i;
    return { label: String(year), value: year };
  }).reverse();
  typeOptions  = [
    { label: 'Fijo',     value: 'FIXED'    as ExpenseType },
    { label: 'Variable', value: 'VARIABLE' as ExpenseType },
  ];
  periodTypeOptions = [
    { label: 'Mensual', value: 'REGULAR' as CondoPeriodType },
    { label: 'Extraordinaria', value: 'EXTRAORDINARY' as CondoPeriodType },
  ];

  get billingMode(): CondoBillingMode {
    return this.config?.billing_mode || 'EXPENSE_PERCENTAGE';
  }

  get isFixedBilling(): boolean {
    return this.billingMode === 'FIXED_FEE';
  }

  get isDialogFixedBilling(): boolean {
    return this.editingPeriod
      ? this.editingPeriod.billing_mode === 'FIXED_FEE'
      : this.isFixedBilling || this.selectedPeriodType === 'EXTRAORDINARY';
  }

  get isDialogExtraordinary(): boolean {
    return this.selectedPeriodType === 'EXTRAORDINARY';
  }

  get fixedFeeTotal(): number {
    return this.fixedFeeRows.reduce((sum, row) => sum + Number(row.amount || 0), 0);
  }

  get unitLabel(): string {
    return terminologyFromConfig(this.config).unitLabel;
  }

  get unitLabelShort(): string {
    return terminologyFromConfig(this.config).unitLabelShort;
  }

  unitDisplay(value?: string | number | null, short = true): string {
    return unitDisplay(value, this.config, short);
  }

  // ── Computed totals ───────────────────────────────────────
  get fixedTotal(): number {
    return [...this.lineItems, ...this.adHocItems]
      .filter(i => i.selected && i.expenseType === 'FIXED')
      .reduce((s, i) => s + (i.amount || 0), 0);
  }
  get variableTotal(): number {
    return [...this.lineItems, ...this.adHocItems]
      .filter(i => i.selected && i.expenseType === 'VARIABLE')
      .reduce((s, i) => s + (i.amount || 0), 0);
  }
  get grandTotal(): number { return this.fixedTotal + this.variableTotal; }

  ngOnInit() { this.load(); }

  load() {
    this.loading = true;
    forkJoin({
      config: this.svc.getConfig(),
      periods: this.svc.getPeriods(),
    }).subscribe({
      next:  ({ config, periods }) => {
        this.config = config;
        this.periods = periods;
        this.loading = false;
      },
      error: () => this.loading = false,
    });
  }

  openNewPeriod() {
    if (!this.can(this.periodPermissions.create)) return;
    this.editingPeriod = null;
    this.selectedMonth = new Date().getMonth() + 1;
    this.selectedYear  = new Date().getFullYear();
    this.selectedPeriodType = 'REGULAR';
    this.adHocItems    = [];
    this.lineItems     = [];
    this.periodNotes   = '';
    this.defaultFixedFee = Number(this.config?.default_fixed_fee || 0);
    this.fixedFeeRows = [];
    this.dialogOwners = [];
    this.loadingItems  = true;
    this.showDialog    = true;

    forkJoin({
      items:     this.svc.getExpenseItems(),
      config:    this.svc.getConfig(),
      catalog:   this.svc.getProvisionCatalog(),
      owners:    this.svc.getOwners(true),
    }).subscribe({
      next: ({ items, config, catalog, owners }) => {
        this.config = config;
        this.dialogOwners = owners.owners;
        this.defaultFixedFee = this.selectedPeriodType === 'EXTRAORDINARY'
          ? 0
          : Number(config.default_fixed_fee || 0);
        if (this.isDialogFixedBilling) {
          this.provisionCatalog = [];
          this.provisionItems = [];
          this.lineItems = [];
          this.fixedFeeRows = this.fixedRowsFromOwners(owners.owners, this.defaultFixedFee, !this.isDialogExtraordinary);
          this.loadingItems = false;
          return;
        }
        this.provisionCatalog = catalog;
        this.provisionItems   = catalog.map(p => ({
          ...p,
          value:       parseFloat(String(p.value)) || 0,
          customValue: (p.calc_type as string) === 'VARIABLE' ? null : parseFloat(String(p.value)) || 0,
          selected:    p.is_active,
        }));
        this.lineItems = items.items
          .filter(i => i.isActive)
          .sort((a, b) => a.displayOrder - b.displayOrder)
          .map(i => ({
            expenseItemId: i.id,
            name:          i.name,
            category:      i.category,
            expenseType:   i.expenseType,
            amount:        i.expenseType === 'VARIABLE' && Number(i.amount || 0) === 0 ? null : i.amount,
            selected:      i.isRecurring,
            isRecurring:   i.isRecurring,
            isAdHoc:       false,
          }));
        this.loadingItems = false;
      },
      error: () => { this.lineItems = []; this.loadingItems = false; },
    });
  }

  onAprovicPeriodsFile(event: Event) {
    if (!this.can(this.periodPermissions.create)) return;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] || null;
    if (!file) return;

    this.confirm.confirm({
      header: 'Cargar períodos APROVIC',
      icon: 'pi pi-file-excel',
      message: `Se cargarán los períodos desde ${file.name}. Luego podrás cargar mora y pagos en la segunda fase.`,
      acceptLabel: 'Cargar períodos',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-success',
      accept: () => this.importAprovicPeriods(file, input),
      reject: () => input.value = '',
    });
  }

  private importAprovicPeriods(file: File, input: HTMLInputElement) {
    this.importingAprovicPeriods = true;
    this.svc.importAprovicPeriods(file).subscribe({
      next: result => {
        this.importingAprovicPeriods = false;
        input.value = '';
        this.msg.add({
          severity: 'success',
          summary: 'Períodos APROVIC cargados',
          detail: `${result.periodsApproved ?? result.periodsUpserted ?? result.periods} períodos listos y ${result.paymentsGenerated ?? 0} alícuotas pendientes generadas.`,
        });
        this.load();
      },
      error: err => {
        this.importingAprovicPeriods = false;
        input.value = '';
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron cargar períodos',
          detail: err.error?.message || 'Revisa el archivo e intenta nuevamente.',
        });
      },
    });
  }

  onAprovicPendingFile(event: Event) {
    if (!this.can(this.periodPermissions.create)) return;
    const input = event.target as HTMLInputElement;
    const pendingFile = input.files?.[0] || null;
    if (!pendingFile) return;
    if (!/pendient|mora|deuda/i.test(pendingFile.name)) {
      this.msg.add({
        severity: 'warn',
        summary: 'Archivo pendiente requerido',
        detail: 'Selecciona el Excel de alícuotas pendientes para cargar mora y pagos.',
      });
      input.value = '';
      return;
    }

    this.confirm.confirm({
      header: 'Cargar mora y pagos APROVIC',
      icon: 'pi pi-file-excel',
      message: `Se usará ${pendingFile.name} para distribuir mora contra los períodos APROVIC ya cargados y cerrar los períodos.`,
      acceptLabel: 'Cargar mora',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-success',
      accept: () => this.importAprovicPending(pendingFile, input),
      reject: () => input.value = '',
    });
  }

  private importAprovicPending(pendingFile: File, input: HTMLInputElement) {
    this.importingAprovic = true;
    this.svc.importAprovicPendingPeriods(pendingFile).subscribe({
      next: result => {
        this.aprovicImportResult = result;
        this.showAprovicImportResult = true;
        this.importingAprovic = false;
        input.value = '';
        this.msg.add({
          severity: 'success',
          summary: 'Mora y pagos cargados',
          detail: `${result.paymentsUpserted ?? result.paymentsToUpsert} pagos procesados, ${result.periodsClosed ?? result.periods} períodos cerrados.`,
        });
        this.load();
      },
      error: err => {
        this.importingAprovic = false;
        input.value = '';
        this.msg.add({
          severity: 'error',
          summary: 'No se pudo importar',
          detail: err.error?.message || 'Revisa el archivo e intenta nuevamente.',
        });
      },
    });
  }

  openEditPeriod(period: CondoExpensePeriod) {
    if (!this.can(this.periodPermissions.update)) return;
    if (period.status !== 'DRAFT') {
      this.msg.add({ severity: 'warn', summary: 'No editable', detail: 'Solo se pueden editar períodos en borrador.' });
      return;
    }
    this.editingPeriod = period;
    this.selectedMonth = period.month;
    this.selectedYear  = period.year;
    this.selectedPeriodType = this.periodType(period);
    this.adHocItems    = [];
    this.lineItems     = [];
    this.periodNotes   = period.notes || '';
    this.defaultFixedFee = Number(period.default_fixed_fee || this.config?.default_fixed_fee || 0);
    this.fixedFeeRows = [];
    this.loadingItems  = true;
    this.showDialog    = true;

    if (period.billing_mode === 'FIXED_FEE') {
      forkJoin({
        period: this.svc.getPeriod(period.id),
        fixedFees: this.svc.getPeriodFixedFees(period.id),
        config: this.svc.getConfig(),
      }).subscribe({
        next: ({ period: fullPeriod, fixedFees, config }) => {
          this.config = config;
          this.editingPeriod = fullPeriod;
          this.selectedMonth = fullPeriod.month;
          this.selectedYear = fullPeriod.year;
          this.periodNotes = fullPeriod.notes || '';
          this.selectedPeriodType = this.periodType(fullPeriod);
          this.defaultFixedFee = Number(fullPeriod.default_fixed_fee || 0);
          this.lineItems = [];
          this.adHocItems = [];
          this.provisionItems = [];
          this.fixedFeeRows = fixedFees.map(row => ({
            ownerId: row.ownerId,
            apartmentNumber: row.owner?.apartmentNumber || '',
            fullName: row.owner?.fullName || '',
            amount: Number(row.amount || 0),
            source: row.source,
            notes: row.notes,
          }));
          this.loadingItems = false;
        },
        error: err => {
          this.loadingItems = false;
          this.showDialog = false;
          this.msg.add({ severity: 'error', summary: 'No se pudo cargar el período', detail: err.error?.message || 'Intenta nuevamente.' });
        },
      });
      return;
    }

    forkJoin({
      period:       this.svc.getPeriod(period.id),
      periodItems:  this.svc.getPeriodExpenseItems(period.id),
      items:        this.svc.getExpenseItems(),
      catalog:      this.svc.getProvisionCatalog(),
      config:       this.svc.getConfig(),
    }).subscribe({
      next: ({ period: fullPeriod, periodItems, items, catalog, config }) => {
        this.config = config;
        this.editingPeriod = fullPeriod;
        this.selectedMonth = fullPeriod.month;
        this.selectedYear  = fullPeriod.year;
        this.selectedPeriodType = this.periodType(fullPeriod);
        this.periodNotes   = fullPeriod.notes || '';

        const periodItemByCatalogId = new Map(
          periodItems
            .filter(item => item.expenseItemId)
            .map(item => [item.expenseItemId, item])
        );
        const existingCatalogIds = new Set(periodItemByCatalogId.keys());
        const catalogRows = items.items
          .filter(item => item.isActive || existingCatalogIds.has(item.id))
          .sort((a, b) => a.displayOrder - b.displayOrder)
          .map(item => {
            const saved = periodItemByCatalogId.get(item.id);
            return {
              expenseItemId: item.id,
              name:          saved?.name || item.name,
              category:      saved?.category || item.category,
              expenseType:   saved?.expenseType || item.expenseType,
              amount:        (saved?.expenseType || item.expenseType) === 'VARIABLE' && Number(saved?.amount ?? item.amount ?? 0) === 0
                ? null
                : saved?.amount ?? item.amount,
              selected:      !!saved,
              isRecurring:   item.isRecurring,
              isAdHoc:       false,
            };
          });
        const orphanCatalogRows = periodItems
          .filter(item => item.expenseItemId && !items.items.some(catalogItem => catalogItem.id === item.expenseItemId))
          .map(item => ({
            expenseItemId: item.expenseItemId || null,
            name:          item.name,
            category:      item.category,
            expenseType:   item.expenseType,
            amount:        item.expenseType === 'VARIABLE' && Number(item.amount || 0) === 0 ? null : item.amount,
            selected:      true,
            isRecurring:   false,
            isAdHoc:       false,
          }));
        this.lineItems = [...catalogRows, ...orphanCatalogRows];
        this.adHocItems = periodItems
          .filter(item => !item.expenseItemId)
          .map(item => ({
            expenseItemId: null,
            name:          item.name,
            category:      item.category,
            expenseType:   item.expenseType,
            amount:        item.amount,
            selected:      true,
            isRecurring:   false,
            isAdHoc:       true,
          }));

        const periodProvisionById = new Map(
          (fullPeriod.provisions || [])
            .filter(provision => provision.provisionId)
            .map(provision => [provision.provisionId, provision])
        );
        this.provisionCatalog = catalog;
        this.provisionItems = catalog.map(provision => {
          const saved = periodProvisionById.get(provision.id);
          const value = parseFloat(String(provision.value)) || 0;
          return {
            ...provision,
            value,
            customValue: (provision.calc_type as string) === 'VARIABLE'
              ? (saved && Number(saved.amount || 0) > 0 ? Number(saved.amount) : null)
              : (saved ? Number(saved.amount || 0) : value),
            selected: !!saved,
          };
        });
        this.loadingItems = false;
      },
      error: err => {
        this.loadingItems = false;
        this.showDialog = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo cargar el período', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  addAdHoc() {
    if (!this.canEditDialog) return;
    this.adHocItems.push({
      expenseItemId: null, name: '', category: 'OTHER',
      expenseType: 'VARIABLE', amount: null,
      selected: true, isRecurring: false, isAdHoc: true,
    });
  }

  removeAdHoc(i: number) {
    if (!this.canEditDialog) return;
    this.adHocItems.splice(i, 1);
  }

  private periodPayload() {
    if (this.isDialogFixedBilling) {
      return {
        month: this.selectedMonth,
        year: this.selectedYear,
        periodType: this.selectedPeriodType,
        defaultFixedFee: Number(this.defaultFixedFee || 0),
        notes: this.periodNotes || undefined,
      };
    }

    const items = [
      ...this.lineItems.filter(i => i.selected),
      ...this.adHocItems.filter(i => Number(i.amount || 0) > 0 && i.name.trim()),
    ].map(i => ({
      expenseItemId: i.expenseItemId,
      name:          i.name || 'Gasto',
      category:      i.category,
      expenseType:   i.expenseType,
      amount:        Number(i.amount || 0),
    }));

    const selectedProvisions = this.provisionItems.filter(p => p.selected);
    const provisionAmounts: Record<string, number> = {};
    for (const p of selectedProvisions) {
      if ((p.calc_type as string) === 'VARIABLE') provisionAmounts[p.id] = Number(p.customValue || 0);
    }

    return {
      month: this.selectedMonth,
      year: this.selectedYear,
      periodType: this.selectedPeriodType,
      items,
      notes:            this.periodNotes || undefined,
      provisionIds:     selectedProvisions.map(p => p.id),
      provisionAmounts: Object.keys(provisionAmounts).length ? provisionAmounts : undefined,
    };
  }

  private fixedFeePayload() {
    return {
      defaultFixedFee: Number(this.defaultFixedFee || 0),
      fees: this.fixedFeeRows
        .filter(row => row.source === 'PERIOD_OVERRIDE')
        .map(row => ({
          ownerId: row.ownerId,
          amount: Number(row.amount || 0),
          notes: row.notes || null,
        })),
    };
  }

  savePeriod() {
    if (!this.canEditDialog) return;
    if (this.editingPeriod) {
      this.updatePeriod();
    } else {
      this.create();
    }
  }

  async create() {
    if (!this.can(this.periodPermissions.create)) return;
    if ((this.isDialogFixedBilling && this.defaultFixedFee <= 0) || (!this.isDialogFixedBilling && this.grandTotal === 0)) return;
    this.saving = true;
    try {
      const period = await firstValueFrom(this.svc.createPeriod(this.periodPayload()));
      if (this.isDialogFixedBilling && this.fixedFeeRows.some(row => row.source === 'PERIOD_OVERRIDE')) {
        await firstValueFrom(this.svc.updatePeriodFixedFees(period.id, this.fixedFeePayload()));
      }
        this.msg.add({ severity: 'success', summary: 'Período creado' });
        this.showDialog = false; this.saving = false; this.load();
    } catch (err: any) {
      this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
      this.saving = false;
    }
  }

  async updatePeriod() {
    if (!this.can(this.periodPermissions.update)) return;
    if (!this.editingPeriod) return;
    const editingFixed = this.editingPeriod.billing_mode === 'FIXED_FEE';
    if ((editingFixed && this.defaultFixedFee <= 0) || (!editingFixed && this.grandTotal === 0)) return;
    this.saving = true;
    const periodName = `${this.monthName(this.selectedMonth)} ${this.selectedYear}`;
    try {
      await firstValueFrom(this.svc.updatePeriod(this.editingPeriod.id, this.periodPayload()));
      if (editingFixed) {
        await firstValueFrom(this.svc.updatePeriodFixedFees(this.editingPeriod.id, this.fixedFeePayload()));
      }
        this.msg.add({ severity: 'success', summary: 'Período actualizado', detail: periodName });
        this.showDialog = false;
        this.saving = false;
        this.editingPeriod = null;
        this.load();
    } catch (err: any) {
      this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
      this.saving = false;
    }
  }

  confirmReopen(period: CondoExpensePeriod) {
    if (!this.can(this.periodPermissions.reopen) || period.status !== 'CLOSED') return;
    this.confirm.confirm({
      header: 'Reabrir período',
      icon: 'pi pi-exclamation-triangle',
      message: `Se reabrirá ${this.monthName(period.month)} ${period.year}. Esto permitirá modificar/eliminar registros de pago. ¿Deseas continuar?`,
      acceptLabel: 'Reabrir',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-warning',
      accept: () => this.reopenPeriod(period),
    });
  }

  reopenPeriod(period: CondoExpensePeriod) {
    if (!this.can(this.periodPermissions.reopen) || period.status !== 'CLOSED') return;
    this.reopeningPeriodId = period.id;
    this.svc.reopenPeriod(period.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Período reabierto', detail: `${this.monthName(period.month)} ${period.year}` });
        this.reopeningPeriodId = '';
        this.load();
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se pudo reabrir', detail: err.error?.message || 'Intenta nuevamente.' });
        this.reopeningPeriodId = '';
      },
    });
  }

  fixedRowsFromOwners(owners: CondoOwner[], defaultFixedFee: number, useOwnerOverrides = true): FixedFeeDraftRow[] {
    return owners
      .filter(owner => owner.isActive)
      .sort((first, second) => String(first.apartmentNumber || '').localeCompare(String(second.apartmentNumber || ''), 'es', { numeric: true, sensitivity: 'base' }))
      .map(owner => ({
        ownerId: owner.id,
        apartmentNumber: owner.apartmentNumber,
        fullName: owner.fullName,
        amount: useOwnerOverrides ? (owner.fixedFeeOverride ?? defaultFixedFee) : defaultFixedFee,
        source: useOwnerOverrides && owner.fixedFeeOverride !== null && owner.fixedFeeOverride !== undefined ? 'OWNER_OVERRIDE' : 'DEFAULT',
        notes: useOwnerOverrides ? (owner.fixedFeeNotes || null) : null,
      }));
  }

  onPeriodTypeChanged() {
    if (this.editingPeriod || this.loadingItems) return;
    this.defaultFixedFee = this.isDialogExtraordinary ? 0 : Number(this.config?.default_fixed_fee || 0);
    if (this.isDialogFixedBilling) {
      this.fixedFeeRows = this.fixedRowsFromOwners(this.dialogOwners, this.defaultFixedFee, !this.isDialogExtraordinary);
    } else {
      this.fixedFeeRows = [];
    }
  }

  onDefaultFixedFeeChanged() {
    if (!this.canEditDialog) return;
    for (const row of this.fixedFeeRows) {
      if (row.source === 'DEFAULT') row.amount = Number(this.defaultFixedFee || 0);
    }
  }

  markFixedFeeOverride(row: FixedFeeDraftRow) {
    if (!this.canEditDialog) return;
    row.source = 'PERIOD_OVERRIDE';
  }

  // ── Helpers ───────────────────────────────────────────────
  monthName(m: number) { return MONTHS[m - 1]; }

  periodType(period: CondoExpensePeriod): CondoPeriodType {
    return period.period_type || period.periodType || 'REGULAR';
  }

  isExtraordinary(period: CondoExpensePeriod): boolean {
    return this.periodType(period) === 'EXTRAORDINARY';
  }

  periodConcept(period: CondoExpensePeriod): string {
    return period.period_concept || period.periodConcept || '';
  }

  isLegacy(period: CondoExpensePeriod): boolean {
    if (period.isLegacy !== undefined) return !!period.isLegacy;
    if (period.dataOrigin) return period.dataOrigin === 'LEGACY';
    return period.data_origin === 'LEGACY';
  }

  legacyNotice(period: CondoExpensePeriod): string {
    return period.legacyNotice || 'Información histórica heredada; validar soporte en el sistema anterior.';
  }

  severity(s: string): TagSeverity {
    return s === 'CLOSED' ? 'danger' : s === 'APPROVED' ? 'success' : 'info';
  }

  periodStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      DRAFT: 'Borrador',
      APPROVED: 'Aprobado',
      CLOSED: 'Cerrado',
    };
    return labels[status] || status;
  }

  fixedSum(p: any): number {
    return ((p.fixed_maintenance || 0) + (p.fixed_security || 0) +
            (p.fixed_cleaning    || 0) + (p.fixed_other    || 0));
  }

  effectiveTotal(p: any): number {
    if (p.billing_mode === 'FIXED_FEE') return parseFloat(p.fixed_fee_total) || 0;
    return parseFloat(p.grand_total) > 0 ? parseFloat(p.grand_total) : parseFloat(p.total_expenses) || 0;
  }

  goToExpenses() { this.router.navigate(['/condominium/expenses']); }

  openBulkUpload(period: CondoExpensePeriod) {
    if (!this.can(this.paymentPermissions.scanOcr)) return;
    this.loadingBulkPeriod = true;
    this.svc.getPeriod(period.id).subscribe({
      next: fullPeriod => {
        this.loadingBulkPeriod = false;
        if (!fullPeriod.payments?.length) {
          this.msg.add({ severity: 'warn', summary: 'Sin alícuotas', detail: 'Primero genera las alícuotas de este período.' });
          return;
        }
        if (fullPeriod.status === 'CLOSED') {
          this.msg.add({ severity: 'warn', summary: 'Período cerrado', detail: 'No se pueden registrar más pagos.' });
          return;
        }
        this.bulkPeriod = fullPeriod;
        this.bulkReceipts = [];
        this.showBulkUpload = true;
      },
      error: err => {
        this.loadingBulkPeriod = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo cargar el período.' });
      },
    });
  }

  onBulkFilesSelected(event: Event) {
    if (!this.can(this.paymentPermissions.scanOcr)) return;
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (!files.length || !this.bulkPeriod) return;

    this.bulkReceipts.push(...files.map(file => ({ file, status: 'queued' as const })));
    input.value = '';
    void this.processBulkQueue();
  }

  private async processBulkQueue() {
    if (this.bulkProcessing || !this.bulkPeriod) return;
    this.bulkProcessing = true;
    try {
      for (const receipt of this.bulkReceipts) {
        if (receipt.status !== 'queued') continue;
        receipt.status = 'scanning';
        try {
          const scan = await firstValueFrom(this.svc.scanPaymentProof(receipt.file, this.bulkPeriod.id));
          receipt.scan = scan;
          receipt.match = scan.matches.length === 1 ? scan.matches[0] : undefined;
          receipt.amount = this.readAmount(scan.extractedData.amount);
          receipt.paymentDate = this.toIsoDate(scan.extractedData.date);
          receipt.status = 'ready';
        } catch (err: any) {
          receipt.status = 'error';
          receipt.error = err.error?.message || 'No se pudo leer el comprobante.';
        }
      }
    } finally {
      this.bulkProcessing = false;
    }
  }

  private readAmount(value: unknown): number | undefined {
    const amount = typeof value === 'number'
      ? value
      : Number(String(value ?? '').replace(/[$\s]/g, '').replace(',', '.'));
    return Number.isFinite(amount) && amount > 0 ? amount : undefined;
  }

  private toIsoDate(value: unknown): string | undefined {
    const date = String(value || '').trim();
    const slash = date.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
    if (slash) return `${slash[3]}-${slash[2].padStart(2, '0')}-${slash[1].padStart(2, '0')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
  }

  isReceiptDateInPeriod(receipt: BulkReceipt): boolean {
    const period = receipt.manualPeriod || this.bulkPeriod;
    return !!period && !!receipt.paymentDate &&
      receipt.paymentDate.slice(0, 7) === `${period.year}-${String(period.month).padStart(2, '0')}`;
  }

  canConfirmReceipt(receipt: BulkReceipt): boolean {
    const match = this.receiptMatch(receipt);
    return !!match && match.paymentStatus !== 'PAID' &&
      !!receipt.amount && this.isReceiptDateInPeriod(receipt) && receipt.status === 'ready';
  }

  receiptMatch(receipt: BulkReceipt): OcrOwnerMatch | undefined {
    return receipt.manualMatch || receipt.match;
  }

  receiptTargetPeriod(receipt: BulkReceipt): CondoExpensePeriod | null {
    return receipt.manualPeriod || this.bulkPeriod;
  }

  pendingAmount(receipt: BulkReceipt): number {
    const match = this.receiptMatch(receipt);
    return match ? Math.max(0, match.totalDue - match.amountPaid) : 0;
  }

  openManualAssignment(receipt: BulkReceipt) {
    if (!this.can(this.paymentPermissions.scanOcr)) return;
    receipt.showManualAssignment = true;
    if (receipt.status === 'error') receipt.status = 'ready';
    if (this.manualPeriods.length || this.loadingManualPeriods) return;
    this.loadingManualPeriods = true;
    this.svc.getPeriods().subscribe({
      next: periods => { this.manualPeriods = periods.filter(p => p.status !== 'CLOSED'); this.loadingManualPeriods = false; },
      error: () => {
        this.loadingManualPeriods = false;
        receipt.error = 'No se pudieron cargar los períodos.';
      },
    });
  }

  onManualPeriodSelected(receipt: BulkReceipt) {
    receipt.manualPaymentId = undefined;
    receipt.manualMatch = undefined;
    receipt.manualPeriod = undefined;
    if (!receipt.manualPeriodId) return;
    this.svc.getPeriod(receipt.manualPeriodId).subscribe({
      next: period => receipt.manualPeriod = period,
      error: err => receipt.error = err.error?.message || 'No se pudieron cargar las alícuotas.',
    });
  }

  onManualPaymentSelected(receipt: BulkReceipt) {
    const payment = receipt.manualPeriod?.payments?.find(p => p.id === receipt.manualPaymentId);
    receipt.manualMatch = payment ? this.asOcrMatch(payment) : undefined;
  }

  private asOcrMatch(payment: AliquotPayment): OcrOwnerMatch {
    return {
      paymentId: payment.id, paymentStatus: payment.status,
      aliquotAmount: payment.aliquotAmount, moraAtBilling: payment.moraAtBilling,
      amountPaid: payment.amountPaid, totalDue: payment.totalDue,
      owner: {
        id: payment.ownerId,
        fullName: payment.owner?.fullName || 'Propietario',
        apartmentNumber: payment.owner?.apartmentNumber || '—',
      },
    };
  }

  ocrConfidence(receipt: BulkReceipt): number | null {
    const confidence = receipt.scan?.extractedData.confidence_score;
    return typeof confidence === 'number' ? confidence : null;
  }

  confirmReceipt(receipt: BulkReceipt) {
    if (!this.can(this.paymentPermissions.scanOcr)) return;
    const match = this.receiptMatch(receipt);
    const targetPeriod = receipt.manualPeriod || this.bulkPeriod;
    if (!targetPeriod || !match || !this.canConfirmReceipt(receipt)) return;
    const periodName = `${this.monthName(targetPeriod.month)} ${targetPeriod.year}`;
    this.confirm.confirm({
      header: 'Confirmar pago detectado',
      message: `Se registrará $${receipt.amount!.toFixed(2)} en la alícuota de ${periodName}, ${this.unitDisplay(match.owner.apartmentNumber, false)}, con fecha ${receipt.paymentDate}. Verifica que corresponde a este mes antes de continuar.`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: `Confirmar ${this.unitDisplay(match.owner.apartmentNumber)}`,
      rejectLabel: 'Cancelar',
      accept: () => this.persistReceipt(receipt),
    });
  }

  private persistReceipt(receipt: BulkReceipt) {
    if (!this.can(this.paymentPermissions.scanOcr)) return;
    const match = this.receiptMatch(receipt);
    if (!match || !receipt.amount || !receipt.paymentDate) return;
    receipt.status = 'confirming';
    this.svc.confirmOcrPayment(match.paymentId, receipt.file, {
      amount: receipt.amount,
      paymentDate: receipt.paymentDate,
      ocrSenderName: receipt.scan?.extractedData.sender_name,
      ocrBank: receipt.scan?.extractedData.bank,
    }).subscribe({
      next: () => {
        receipt.status = 'confirmed';
        this.load();
        this.msg.add({ severity: 'success', summary: 'Pago registrado', detail: this.unitDisplay(match.owner.apartmentNumber, false) });
      },
      error: err => {
        receipt.status = 'ready';
        receipt.error = err.error?.message || 'No se pudo guardar el pago.';
        this.msg.add({ severity: 'error', summary: 'No se registró el pago', detail: receipt.error });
      },
    });
  }

  confirmDelete(p: CondoExpensePeriod) {
    if (!this.can(this.periodPermissions.delete)) return;
    this.confirm.confirm({
      header: 'Eliminar período',
      message: `¿Eliminar <strong>${this.monthName(p.month)} ${p.year}</strong>? Se borrarán todas las alícuotas, pagos y movimientos de fondos asociados. Esta acción no se puede deshacer.`,
      icon: 'pi pi-exclamation-triangle',
      acceptLabel: 'Sí, eliminar',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-danger',
      accept: () => this.deletePeriod(p),
    });
  }

  private deletePeriod(p: CondoExpensePeriod) {
    if (!this.can(this.periodPermissions.delete)) return;
    this.deleting = true;
    this.svc.deletePeriod(p.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Período eliminado', detail: `${this.monthName(p.month)} ${p.year}` });
        this.deleting = false;
        this.load();
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.deleting = false;
      },
    });
  }
}
