import { Component, ElementRef, inject, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { FormBuilder, ReactiveFormsModule, Validators, FormsModule } from '@angular/forms';
import { firstValueFrom, forkJoin } from 'rxjs';
import { TableModule } from 'primeng/table';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputTextModule } from 'primeng/inputtext';
import { CalendarModule } from 'primeng/calendar';
import { TagModule } from 'primeng/tag';
import { TooltipModule } from 'primeng/tooltip';
import { ToastModule } from 'primeng/toast';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { FileUploadModule } from 'primeng/fileupload';
import { ImageModule } from 'primeng/image';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { DropdownModule } from 'primeng/dropdown';
import { MenuModule } from 'primeng/menu';
import { MessageService, ConfirmationService, MenuItem } from 'primeng/api';
import { AliquotEmailJobStatus, CondominiumService } from '../../../shared/models/condominium.service';
import { AliquotPayment, AliquotPaymentRecord, CondoConfig, CondoExpensePeriod, CondoFixedFeeSource, CondoPeriodExpenseItem, CondoPeriodType, OcrOwnerMatch, OcrScanResult, PaymentExtra, PaymentStatus, ResidentAppliedMoraPeriod } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';
import { AuthService } from '../../../core/services/auth.service';
import { BillingDataSectionComponent } from '../../../shared/components/billing-data-section/billing-data-section.component';
import { BillingDataPayload } from '../../../shared/models/models';

const MONTHS = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
const MAX_BULK_OCR_RECEIPTS = 50;
const OCR_REQUEST_CONCURRENCY = 3;
const EXPENSE_CATEGORY_LABELS: Record<string, string> = {
  MAINTENANCE: 'Mantenimiento',
  SECURITY: 'Seguridad',
  CLEANING: 'Limpieza',
  UTILITIES: 'Servicios básicos',
  ADMINISTRATION: 'Administración',
  OTHER: 'Otros',
};
type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;
type BulkReceiptStatus = 'queued' | 'scanning' | 'ready' | 'error' | 'confirming' | 'confirmed';
type BulkReceiptSource = 'receipt' | 'movement-pdf' | 'movement-row' | 'movement-excel' | 'movement-excel-row';
type EmailAttachmentMode = 'WITH_BALANCE' | 'ALIQUOT_ONLY';
type EmailOptionsTarget = 'bulk' | 'single';

interface BulkReceipt {
  id?: string;
  file: File;
  source?: BulkReceiptSource;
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
  description?: string;
  suggestedByAmount?: boolean;
  movementProofUrl?: string;
  movementProofPublicId?: string;
  movementSourceType?: 'OCR' | 'BANK_MOVEMENT';
  movementRowData?: Record<string, unknown>;
  matchConfidence?: number;
  matchReason?: string;
  rowNumber?: number;
  movementReference?: string;
  duplicateMovementReference?: boolean;
  duplicateMessage?: string;
}

interface AliquotPreviewRow {
  ownerId: string;
  apartmentNumber: string;
  fullName: string;
  participationPct: number;
  amount: number;
  source?: CondoFixedFeeSource;
}

type MoraPaymentProof = NonNullable<AliquotPayment['moraPaymentProofs']>[number];

@Component({
  selector: 'app-condo-period-detail',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule, RouterModule,
    TableModule, ButtonModule, DialogModule, InputTextModule,
    CalendarModule, TagModule, TooltipModule, ToastModule, ConfirmDialogModule,
    FileUploadModule, ImageModule, InputTextareaModule, DropdownModule, MenuModule, HasPermissionDirective, BillingDataSectionComponent],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-period-detail.component.html',
  styleUrl: './condo-period-detail.component.css',
})
export class CondoPeriodDetailComponent implements OnInit, OnDestroy {
  @ViewChild('movementPdfInput') movementPdfInput?: ElementRef<HTMLInputElement>;
  @ViewChild('movementExcelInput') movementExcelInput?: ElementRef<HTMLInputElement>;

  private route = inject(ActivatedRoute);
  private svc = inject(CondominiumService);
  private fb = inject(FormBuilder);
  private msg = inject(MessageService);
  private confirm = inject(ConfirmationService);
  private sanitizer = inject(DomSanitizer);
  private auth = inject(AuthService);

  readonly periodDetailPermissions = {
    view: 'condo_period_detail.view',
    update: 'condo_period_detail.update',
    delete: 'condo_period_detail.delete',
    generate: 'condo_period_detail.generate',
    close: 'condo_period_detail.close',
    registerPayment: 'condo_period_detail.register_payment',
    upload: 'condo_period_detail.upload',
    scanOcr: 'condo_period_detail.scan_ocr',
    downloadPdf: 'condo_period_detail.download_pdf',
    sendEmail: 'condo_period_detail.send_email',
  } as const;

  period: CondoExpensePeriod | null = null;
  config: CondoConfig | null = null;
  expenseItems: CondoPeriodExpenseItem[] = [];
  loading = false; generating = false; sending = false; closing = false;
  saving = false; uploadingProof = false; deletingProof = false;
  deletingPaymentRecordId = '';
  deletingMoraPaymentRecordId = '';
  loadingPaymentDetailsId = '';
  sendingPaymentId: string | null = null;
  emailJob: AliquotEmailJobStatus | null = null;
  showEmailJobSummary = false;
  showEmailOptionsDialog = false;
  emailOptionsTarget: EmailOptionsTarget = 'bulk';
  emailOptionsPayment: AliquotPayment | null = null;
  emailAttachmentMode: EmailAttachmentMode = 'WITH_BALANCE';
  readonly emailAttachmentOptions = [
    { label: 'Alícuota + balance general', value: 'WITH_BALANCE' },
    { label: 'Solo alícuota', value: 'ALIQUOT_ONLY' },
  ];
  private emailJobPollTimer: ReturnType<typeof setInterval> | null = null;
  headerActionItems: MenuItem[] = [];

  showPaymentDialog = false;
  showPaymentSuccessDialog = false;
  registeredPaymentTransactionId = '';
  downloadingNewPaymentReceipt = false;
  showProofDialog   = false;
  showExtraDialog   = false;
  showBulkUpload    = false;
  showBulkReadComplete = false;
  showCandidateMatchesDialog = false;
  bulkReceiptSearch = '';
  showProofPreview  = false;
  showPeriodDetails = false;
  showAliquotPreview = false;
  showAliquotPreviewDetails = false;
  showMoraProofsDialog = false;
  showPaymentRecordsDialog = false;
  selectedPayment: AliquotPayment | null = null;
  selectedCandidateReceipt: BulkReceipt | null = null;
  selectedMoraProofPayment: AliquotPayment | null = null;
  selectedPaymentRecordsPayment: AliquotPayment | null = null;
  selectedFile: File | null = null;
  paymentBillingData: BillingDataPayload | undefined;
  paymentBillingValid = true;
  showOcrBillingDialog = false;
  ocrBillingData: BillingDataPayload | undefined;
  ocrBillingValid = true;
  pendingReceiptForBilling: BulkReceipt | null = null;
  proofPreviewUrl = '';
  proofPreviewResource: SafeResourceUrl | null = null;
  proofPreviewIsPdf = false;
  private proofPreviewObjectUrl: string | null = null;
  bulkProcessing = false;
  bulkReadCompletedCount = 0;
  bulkReadErrorCount = 0;
  importingMovements = false;
  showMovementLoading = false;
  bulkReceipts: BulkReceipt[] = [];
  movementPdfFile: File | null = null;
  movementExcelFile: File | null = null;
  manualPeriods: CondoExpensePeriod[] = [];
  loadingManualPeriods = false;
  loadingAliquotPreview = false;
  aliquotPreviewRows: AliquotPreviewRow[] = [];
  aliquotPreviewBase = 0;
  aliquotPreviewParticipation = 0;

  // ── Extras ─────────────────────────────────────────────
  savingExtra   = false;
  deletingExtra: string | null = null;  // ID del extra que se está borrando
  editingExtra:  PaymentExtra | null = null;
  newExtraAmount: number | null = null;
  newExtraNotes  = '';
  editExtraAmount = 0;
  editExtraNotes  = '';

  paymentForm = this.fb.group({
    amountPaid: [null as number | null, [Validators.required, Validators.min(0.01)]],
    paymentDate: [null as Date | null, Validators.required],
    paymentMonth: ['', [Validators.required, Validators.pattern(/^\d{4}-\d{2}$/)]],
    notes: [''],
  });

  get monthName() { return this.period ? MONTHS[this.period.month - 1] : ''; }
  get fixedSum(): number {
    if (this.expenseItems.length > 0) {
      return this.expenseItems
        .filter(i => i.expenseType === 'FIXED')
        .reduce((s, i) => s + i.amount, 0);
    }
    // Fallback for periods without stored expense items
    if (!this.period) return 0;
    return (this.period.fixed_maintenance || 0) + (this.period.fixed_security || 0) +
           (this.period.fixed_cleaning    || 0) + (this.period.fixed_other    || 0);
  }

  get variableSum(): number {
    if (this.expenseItems.length > 0) {
      return this.expenseItems
        .filter(i => i.expenseType === 'VARIABLE')
        .reduce((s, i) => s + i.amount, 0);
    }
    return parseFloat(String(this.period?.variable_expenses || 0));
  }

  periodPending(payment: AliquotPayment): number {
    return Math.max(0, payment.totalDue - payment.amountPaid);
  }

  isLegacyRecord(value: { isLegacy?: boolean; isHistorical?: boolean; dataOrigin?: string; data_origin?: string } | null | undefined): boolean {
    if (value?.isHistorical) return true;
    if (value?.isLegacy !== undefined) return !!value.isLegacy;
    if (value?.dataOrigin) return value.dataOrigin === 'LEGACY';
    return value?.data_origin === 'LEGACY';
  }

  legacyNotice(value?: { legacyNotice?: string | null; isHistorical?: boolean } | null): string {
    if (value?.isHistorical && !value?.legacyNotice) return 'Período regularizado mediante un pago anual con descuento.';
    return value?.legacyNotice || 'Información histórica heredada; validar soporte en el sistema anterior.';
  }

  isOverduePaymentSettled(payment: AliquotPayment): boolean {
    return !!payment.wasOverdue && this.periodPending(payment) <= 0.01;
  }

  get enteredPaymentAmount(): number {
    return Number(this.paymentForm.controls.amountPaid.value || 0);
  }

  get ownerMoraAvailable(): number {
    return Number(this.selectedPayment?.owner?.moraAmount || 0);
  }

  get moraToApply(): number {
    return Math.min(this.enteredPaymentAmount, this.ownerMoraAvailable);
  }

  get finalMoraAfterPayment(): number {
    return Math.max(0, this.ownerMoraAvailable - this.moraToApply);
  }

  get isSelectedPeriodClosed(): boolean {
    return this.period?.status === 'CLOSED';
  }

  get canManageExtras(): boolean {
    return this.period?.status !== 'CLOSED' && this.selectedPayment?.status !== 'PAID';
  }

  get canDeletePaymentRecords(): boolean {
    return this.period?.status !== 'CLOSED' && this.can(this.periodDetailPermissions.delete);
  }

  canManagePaymentExtras(payment: AliquotPayment): boolean {
    return this.period?.status !== 'CLOSED' && payment.status !== 'PAID';
  }

  get periodProvisions() {
    return this.period?.provisions || [];
  }

  get canConfirmAliquotPreview(): boolean {
    return this.aliquotPreviewRows.length > 0 &&
      (this.isFixedFeePeriod || !this.hasInvalidAliquotPreviewParticipation) &&
      !this.generating;
  }

  get hasInvalidAliquotPreviewParticipation(): boolean {
    return Math.abs(this.aliquotPreviewParticipation - 100) > 0.01;
  }

  get canManagePeriodPayments(): boolean {
    return !!this.period?.payments?.length && this.period.status !== 'CLOSED';
  }

  can(permission: string): boolean {
    return this.auth.hasPermission(permission);
  }

  canAny(permissions: string[]): boolean {
    return permissions.some(permission => this.can(permission));
  }

  get canShowPaymentActions(): boolean {
    return this.canRegisterPayment ||
      this.canAny([
        this.periodDetailPermissions.downloadPdf,
        this.periodDetailPermissions.sendEmail,
      ]);
  }

  get canRegisterPayment(): boolean {
    return this.can(this.periodDetailPermissions.registerPayment);
  }

  get canUploadPaymentProof(): boolean {
    return this.can(this.periodDetailPermissions.upload);
  }

  get paymentTableColumnCount(): number {
    const baseColumns = this.isFixedFeePeriod ? 11 : 12;
    return baseColumns + (this.canShowPaymentActions ? 1 : 0);
  }

  get hasHeaderActions(): boolean {
    return this.headerActionItems.length > 0;
  }

  get isFixedFeePeriod(): boolean {
    return this.period?.billing_mode === 'FIXED_FEE';
  }

  get isExtraordinaryPeriod(): boolean {
    return !!this.period && this.periodType(this.period) === 'EXTRAORDINARY';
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

  refreshHeaderActionItems() {
    const actions: MenuItem[] = [
      {
        label: 'Ver detalles',
        icon: 'pi pi-info-circle',
        styleClass: 'period-action-detail',
        command: () => this.showPeriodDetails = true,
      },
    ];

    if (this.canManagePeriodPayments && this.can(this.periodDetailPermissions.scanOcr)) {
      actions.push(
        {
          label: 'Importar movimientos PDF',
          icon: this.importingMovements ? 'pi pi-spin pi-spinner' : 'pi pi-file-pdf',
          styleClass: 'period-action-pdf',
          disabled: this.importingMovements,
          command: () => this.openMovementPdfPicker(),
        },
        {
          label: 'Importar movimientos Excel',
          icon: this.importingMovements ? 'pi pi-spin pi-spinner' : 'pi pi-file-excel',
          styleClass: 'period-action-excel',
          disabled: this.importingMovements,
          command: () => this.openMovementExcelPicker(),
        },
      );
    }

    if (this.canManagePeriodPayments && this.can(this.periodDetailPermissions.sendEmail)) {
      actions.push(
        {
          label: 'Enviar correos',
          icon: this.sending || this.isEmailJobActive ? 'pi pi-spin pi-spinner' : 'pi pi-send',
          styleClass: 'period-action-success',
          disabled: this.sending || this.isEmailJobActive,
          command: () => this.openEmailOptions(),
        },
      );
    }

    if (this.period?.status === 'APPROVED' && this.can(this.periodDetailPermissions.close)) {
      actions.push(
        { separator: true },
        {
          label: 'Cerrar período',
          icon: this.closing ? 'pi pi-spin pi-spinner' : 'pi pi-lock',
          styleClass: 'period-action-warning',
          disabled: this.closing,
          command: () => this.confirmClose(),
        },
      );
    }

    this.headerActionItems = actions;
  }

  openHeaderActionsMenu(event: Event, menu: { model?: MenuItem[]; toggle: (event: Event) => void }) {
    this.refreshHeaderActionItems();
    menu.model = this.headerActionItems;
    menu.toggle(event);
  }

  get amountForCurrentPeriod(): number {
    if (this.isSelectedPeriodClosed) return 0;
    return this.selectedPayment
      ? Math.min(Math.max(0, this.enteredPaymentAmount - this.moraToApply), this.periodPending(this.selectedPayment))
      : 0;
  }

  get hasMoraPriority(): boolean {
    return this.ownerMoraAvailable > 0;
  }

  get paymentMaxAmount(): number {
    if (!this.selectedPayment) return 0;
    return this.isSelectedPeriodClosed
      ? this.ownerMoraAvailable
      : this.periodPending(this.selectedPayment) + this.ownerMoraAvailable;
  }

  get paymentAmountAllowed(): boolean {
    return !!this.selectedPayment && this.enteredPaymentAmount > 0;
  }

  get isEmailJobActive(): boolean {
    return !!this.emailJob && ['QUEUED', 'RUNNING'].includes(this.emailJob.status);
  }

  get emailJobProgressPct(): number {
    if (!this.emailJob?.total) return 0;
    const done = this.emailJob.sent + this.emailJob.failed + this.emailJob.skipped;
    return Math.round(done / this.emailJob.total * 100);
  }

  emailStatus(payment: AliquotPayment): string {
    if (!payment.owner?.email) return 'SKIPPED_NO_EMAIL';
    return payment.emailSendStatus || 'NOT_SENT';
  }

  emailStatusLabel(payment: AliquotPayment): string {
    const labels: Record<string, string> = {
      NOT_SENT: 'No enviado',
      QUEUED: 'En cola',
      SENDING: 'Enviando',
      SENT: 'Enviado',
      FAILED: 'Fallido',
      SKIPPED_NO_EMAIL: 'Sin correo',
    };
    return labels[this.emailStatus(payment)] || 'No enviado';
  }

  emailStatusSeverity(payment: AliquotPayment): TagSeverity {
    const severities: Record<string, TagSeverity> = {
      NOT_SENT: 'secondary',
      QUEUED: 'info',
      SENDING: 'info',
      SENT: 'success',
      FAILED: 'danger',
      SKIPPED_NO_EMAIL: 'warning',
    };
    return severities[this.emailStatus(payment)] || 'secondary';
  }

  emailStatusTooltip(payment: AliquotPayment): string {
    if (!payment.owner?.email) return 'El propietario no tiene correo registrado.';
    if (payment.emailLastError) return payment.emailLastError;
    if (payment.emailSentAt) return `Último envío: ${new Date(payment.emailSentAt).toLocaleString()}`;
    if (payment.emailLastAttemptAt) return `Último intento: ${new Date(payment.emailLastAttemptAt).toLocaleString()}`;
    return 'Aún no se ha enviado correo de esta alícuota.';
  }

  isPaymentEmailBusy(payment: AliquotPayment): boolean {
    return ['QUEUED', 'SENDING'].includes(this.emailStatus(payment));
  }

  emailActionTooltip(payment: AliquotPayment): string {
    if (!payment.owner?.email) return 'El propietario no tiene correo registrado';
    if (this.isPaymentEmailBusy(payment)) return 'El correo está en proceso';
    return this.emailStatus(payment) === 'SENT' ? 'Reenviar correo' : 'Enviar correo';
  }

  canSendPaymentEmail(payment: AliquotPayment): boolean {
    return !!this.period &&
      !!payment.owner?.email &&
      payment.status !== 'PAID' &&
      !this.isPaymentEmailBusy(payment) &&
      !this.sendingPaymentId;
  }

  canQueueBulkPaymentEmail(payment: AliquotPayment): boolean {
    return !!payment.owner?.email &&
      ['PENDING', 'PARTIAL', 'OVERDUE'].includes(payment.status) &&
      this.emailStatus(payment) !== 'SENT' &&
      !this.isPaymentEmailBusy(payment);
  }

  get emailIncludeBalance(): boolean {
    return this.emailAttachmentMode === 'WITH_BALANCE';
  }

  get emailOptionsHeader(): string {
    return this.emailOptionsTarget === 'single' ? 'Enviar correo individual' : 'Enviar correos masivos';
  }

  get emailOptionsDetail(): string {
    if (this.emailOptionsTarget === 'single' && this.emailOptionsPayment) {
      return `${this.unitDisplay(this.emailOptionsPayment.owner?.apartmentNumber || '')} · ${this.emailOptionsPayment.owner?.fullName || 'Propietario'}`;
    }
    return `${this.period?.payments?.filter(payment => this.canQueueBulkPaymentEmail(payment)).length || 0} alícuota(s) pendiente(s) con correo registrado`;
  }

  openEmailOptions(payment?: AliquotPayment) {
    if (!this.can(this.periodDetailPermissions.sendEmail)) return;
    if (payment && !this.canSendPaymentEmail(payment)) return;
    if (!payment && (!this.period || this.sending || this.isEmailJobActive)) return;

    this.emailOptionsTarget = payment ? 'single' : 'bulk';
    this.emailOptionsPayment = payment || null;
    this.emailAttachmentMode = 'WITH_BALANCE';
    this.showEmailOptionsDialog = true;
  }

  confirmEmailOptions() {
    this.showEmailOptionsDialog = false;
    if (this.emailOptionsTarget === 'single' && this.emailOptionsPayment) {
      this.sendEmailToPayment(this.emailOptionsPayment);
      return;
    }
    this.sendEmails();
  }

  private refreshEmailJobStatus(periodId: string, updateRows = true) {
    this.svc.getAliquotEmailJob(periodId).subscribe({
      next: job => {
        this.emailJob = job;
        if (this.isEmailJobActive) this.startEmailJobPolling(periodId);
        if (updateRows) this.loadPeriod(periodId, false, false);
      },
      error: () => {},
    });
  }

  private startEmailJobPolling(periodId: string) {
    if (this.emailJobPollTimer) return;
    this.emailJobPollTimer = setInterval(() => {
      this.svc.getAliquotEmailJob(periodId).subscribe({
        next: job => {
          this.emailJob = job;
          this.loadPeriod(periodId, false, false);
          if (!this.isEmailJobActive) this.stopEmailJobPolling();
        },
        error: () => this.stopEmailJobPolling(),
      });
    }, 3000);
  }

  private stopEmailJobPolling() {
    if (!this.emailJobPollTimer) return;
    clearInterval(this.emailJobPollTimer);
    this.emailJobPollTimer = null;
  }

  ngOnInit() {
    this.route.params.subscribe(p => this.loadPeriod(p['id']));
  }

  ngOnDestroy() {
    this.stopEmailJobPolling();
    this.revokeProofPreviewObjectUrl();
  }

  loadPeriod(id: string, showLoading = true, refreshJob = true) {
    if (showLoading) this.loading = true;
    forkJoin({
      period:       this.svc.getPeriod(id),
      expenseItems: this.svc.getPeriodExpenseItems(id),
      config:       this.svc.getConfig(),
    }).subscribe({
      next: ({ period, expenseItems, config }) => {
        this.config = config;
        this.period = {
          ...period,
          payments: [...(period.payments || [])].sort((first, second) =>
            String(first.owner?.apartmentNumber || '').localeCompare(
              String(second.owner?.apartmentNumber || ''),
              'es',
              { numeric: true, sensitivity: 'base' },
            ),
          ),
        };
        this.expenseItems = expenseItems;
        this.loading      = false;
        this.refreshHeaderActionItems();
        if (refreshJob) this.refreshEmailJobStatus(id, false);
      },
      error: () => this.loading = false,
    });
  }

  openAliquotPreview() {
    if (!this.can(this.periodDetailPermissions.generate)) return;
    if (!this.period) return;
    this.loadingAliquotPreview = true;
    this.showAliquotPreview = true;
    this.showAliquotPreviewDetails = false;
    this.aliquotPreviewRows = [];
    this.aliquotPreviewBase = this.isFixedFeePeriod
      ? Number(this.period.default_fixed_fee || 0)
      : Number(this.period.grand_total || 0) > 0
        ? Number(this.period.grand_total)
        : Number(this.period.total_expenses || 0);

    if (this.isFixedFeePeriod) {
      this.svc.getPeriodFixedFees(this.period.id).subscribe({
        next: fixedFees => {
          this.aliquotPreviewParticipation = 0;
          this.aliquotPreviewRows = fixedFees
            .filter(row => row.owner?.isActive !== false)
            .map(row => ({
              ownerId: row.ownerId,
              apartmentNumber: row.owner?.apartmentNumber || '',
              fullName: row.owner?.fullName || '',
              participationPct: Number(row.owner?.participationPct || 0),
              amount: Number(row.amount || 0),
              source: row.source,
            }));
          this.loadingAliquotPreview = false;
        },
        error: err => {
          this.loadingAliquotPreview = false;
          this.msg.add({ severity: 'error', summary: 'No se pudo previsualizar', detail: err.error?.message || 'Intenta nuevamente.' });
        },
      });
      return;
    }

    this.svc.getOwners(true).subscribe({
      next: ({ owners }) => {
        const activeOwners = owners
          .filter(owner => owner.isActive)
          .sort((first, second) =>
            String(first.apartmentNumber || '').localeCompare(
              String(second.apartmentNumber || ''),
              'es',
              { numeric: true, sensitivity: 'base' },
            ),
          );
        this.aliquotPreviewParticipation = Math.round(
          activeOwners.reduce((sum, owner) => sum + Number(owner.participationPct || 0), 0) * 100
        ) / 100;
        this.aliquotPreviewRows = activeOwners.map(owner => ({
          ownerId: owner.id,
          apartmentNumber: owner.apartmentNumber,
          fullName: owner.fullName,
          participationPct: Number(owner.participationPct || 0),
          amount: Math.round(this.aliquotPreviewBase * Number(owner.participationPct || 0) / 100 * 100) / 100,
        }));
        this.loadingAliquotPreview = false;
      },
      error: err => {
        this.loadingAliquotPreview = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo previsualizar', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  generate() {
    if (!this.can(this.periodDetailPermissions.generate)) return;
    if (!this.period || !this.canConfirmAliquotPreview) return;
    this.generating = true;
    const id = this.period.id;
    this.svc.generateAliquots(id).subscribe({
      next: () => {
        this.generating = false;
        this.showAliquotPreview = false;
        this.msg.add({ severity: 'success', summary: 'Alícuotas generadas' });
        this.loadPeriod(id);
      },
      error: (err) => { this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message }); this.generating = false; },
    });
  }

  fixedFeeSourceLabel(source?: CondoFixedFeeSource): string {
    const labels: Record<CondoFixedFeeSource, string> = {
      DEFAULT: 'Base',
      OWNER_OVERRIDE: 'Excepción',
      PERIOD_OVERRIDE: 'Ajuste del mes',
    };
    return source ? labels[source] : 'Base';
  }

  sendEmails() {
    if (!this.can(this.periodDetailPermissions.sendEmail)) return;
    if (!this.period) return;
    this.sending = true;
    this.svc.sendAliquotEmails(this.period.id, { includeBalance: this.emailIncludeBalance }).subscribe({
      next: (r) => {
        this.emailJob = r;
        this.startEmailJobPolling(this.period!.id);
        this.msg.add({
          severity: r.total > 0 ? 'success' : 'info',
          summary: r.total > 0 ? 'Envío iniciado' : 'Sin correos pendientes',
          detail: r.total > 0 ? `${r.total} alícuota(s) en proceso, una por una.` : 'No hay propietarios pendientes sin envío previo.',
        });
        this.sending = false;
        this.loadPeriod(this.period!.id, false);
      },
      error: err => {
        this.sending = false;
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron enviar los correos',
          detail: err.error?.message || 'Revisa la configuración SMTP de Amazon SES.',
        });
      },
    });
  }

  sendEmailToPayment(payment: AliquotPayment) {
    if (!this.can(this.periodDetailPermissions.sendEmail)) return;
    if (!this.canSendPaymentEmail(payment)) return;
    const period = this.period!;
    this.sendingPaymentId = payment.id;
    this.svc.sendAliquotEmail(period.id, payment.id, { includeBalance: this.emailIncludeBalance }).subscribe({
      next: r => {
        this.msg.add({
          severity: 'success',
          summary: 'Correo enviado',
          detail: `${this.unitDisplay(r.unitNumber)} — ${r.ownerEmail}`,
        });
        this.sendingPaymentId = null;
        this.loadPeriod(period.id, false);
      },
      error: err => {
        this.sendingPaymentId = null;
        this.loadPeriod(period.id, false);
        this.msg.add({
          severity: 'error',
          summary: 'No se pudo enviar el correo',
          detail: err.error?.message || 'Revisa la configuración SMTP de Amazon SES.',
        });
      },
    });
  }

  confirmClose() {
    if (!this.can(this.periodDetailPermissions.close)) return;
    this.confirm.confirm({
      header: 'Cerrar período',
      message: 'Los pagos pendientes se marcarán como mora y se acumulará en el saldo de cada propietario. ¿Continuar?',
      accept: () => this.closePeriod(),
    });
  }

  closePeriod() {
    if (!this.can(this.periodDetailPermissions.close)) return;
    if (!this.period) return;
    this.closing = true;
    this.svc.closePeriod(this.period.id).subscribe({
      next: () => {
        this.closing = false;
        this.msg.add({ severity: 'info', summary: 'Período cerrado', detail: '' });
        this.loadPeriod(this.period!.id);
      },
      error: (err) => {
        this.closing = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo cerrar el período', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  // ── Carga masiva de comprobantes ─────────────────────────
  openBulkUpload() {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (!this.period?.payments?.length) {
      this.msg.add({ severity: 'warn', summary: 'Sin alícuotas', detail: 'Primero genera las alícuotas de este período.' });
      return;
    }
    this.bulkReceipts = [];
    this.showBulkReadComplete = false;
    this.showBulkUpload = true;
  }

  onBulkFilesSelected(event: Event) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    if (!files.length || !this.period) return;

    const currentReceiptCount = this.bulkReceipts.filter(receipt =>
      !receipt.source || receipt.source === 'receipt'
    ).length;
    const availableSlots = Math.max(0, MAX_BULK_OCR_RECEIPTS - currentReceiptCount);
    const acceptedFiles = files.slice(0, availableSlots);
    const rejectedCount = files.length - acceptedFiles.length;

    if (!acceptedFiles.length) {
      input.value = '';
      this.msg.add({
        severity: 'warn',
        summary: 'Máximo alcanzado',
        detail: `Solo se permiten ${MAX_BULK_OCR_RECEIPTS} comprobantes por carga.`,
      });
      return;
    }

    this.bulkReceipts = [
      ...this.bulkReceipts,
      ...acceptedFiles.map(file => ({ file, source: 'receipt' as const, status: 'queued' as const })),
    ];
    input.value = '';
    if (rejectedCount > 0) {
      this.msg.add({
        severity: 'warn',
        summary: 'Límite de comprobantes',
        detail: `Se agregaron ${acceptedFiles.length}. Se omitieron ${rejectedCount} porque el máximo por carga es ${MAX_BULK_OCR_RECEIPTS}.`,
      });
    }
    void this.processBulkQueue();
  }

  onMovementPdfSelected(event: Event) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !this.period) return;
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      this.msg.add({ severity: 'warn', summary: 'Archivo inválido', detail: 'Selecciona un archivo PDF de movimientos.' });
      return;
    }

    this.movementPdfFile = file;
    this.importMovementPdf(file);
  }

  onMovementExcelSelected(event: Event) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !this.period) return;
    if (!/(\.xlsx|\.xls)$/i.test(file.name)) {
      this.msg.add({ severity: 'warn', summary: 'Archivo inválido', detail: 'Selecciona un archivo Excel de movimientos.' });
      return;
    }

    this.movementExcelFile = file;
    this.importMovementExcel(file);
  }

  openMovementPdfPicker() {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    this.movementPdfInput?.nativeElement.click();
  }

  openMovementExcelPicker() {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    this.movementExcelInput?.nativeElement.click();
  }

  private importMovementPdf(file: File) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (!this.period) return;
    this.importingMovements = true;
    this.showMovementLoading = true;
    this.bulkReceipts = [];
    this.svc.importMovementPdf(file, this.period.id).subscribe({
      next: result => {
        const receipts: BulkReceipt[] = result.transactions.map((transaction, index) => {
          const scan: OcrScanResult = {
            filename: result.filename,
            extractedData: {
              sender_name: transaction.description,
              amount: transaction.amount,
              date: transaction.paymentDate,
              bank: 'Movimientos bancarios',
            },
            matches: transaction.matches,
            suggestedMatches: transaction.suggestedMatches,
          };
          return {
            id: `${transaction.id}-${Date.now()}-${index}`,
            file,
            source: 'movement-row',
            status: 'ready',
            scan,
            match: transaction.matches.length === 1
              ? transaction.matches[0]
              : transaction.suggestedMatches?.length === 1
                ? transaction.suggestedMatches[0]
                : undefined,
            amount: transaction.amount,
            paymentDate: transaction.paymentDate,
            description: transaction.description,
            suggestedByAmount: transaction.matches.length === 0 && transaction.suggestedMatches?.length === 1,
            movementProofUrl: result.proofUrl,
            movementProofPublicId: result.proofPublicId,
          };
        });
        this.openBulkReceiptResults(this.sortBulkReceiptsByMatches(receipts));
        this.msg.add({
          severity: receipts.length ? 'success' : 'warn',
          summary: receipts.length ? 'Pagos cargados' : 'Sin ingresos',
          detail: receipts.length
            ? `${receipts.length} ingreso(s) encontrado(s). Confirma cada pago antes de registrarlo.`
            : 'No se encontraron ingresos (+) para registrar.',
        });
      },
      error: err => {
        const message = err.error?.message || 'Intenta nuevamente con el PDF de movimientos.';
        this.openBulkReceiptResults([{
          id: `movement-error-${Date.now()}`,
          file,
          source: 'movement-pdf',
          status: 'error',
          error: message,
          description: 'PDF de movimientos',
        }]);
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron cargar los pagos',
          detail: message,
        });
        this.importingMovements = false;
        this.showMovementLoading = false;
      },
      complete: () => {
        this.importingMovements = false;
        this.showMovementLoading = false;
      },
    });
  }

  private importMovementExcel(file: File) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (!this.period) return;
    this.importingMovements = true;
    this.showMovementLoading = true;
    this.bulkReceipts = [];
    this.svc.importMovementExcel(file, this.period.id).subscribe({
      next: result => {
        const receipts: BulkReceipt[] = result.transactions.map((transaction, index) => {
          const scan: OcrScanResult = {
            filename: result.filename,
            extractedData: {
              sender_name: transaction.description,
              amount: transaction.amount,
              date: transaction.paymentDate,
              bank: 'Excel de movimientos',
              confidence_score: transaction.matchConfidence ?? null,
            },
            matches: transaction.matches,
            suggestedMatches: transaction.suggestedMatches,
          };
          return {
            id: `${transaction.id}-${Date.now()}-${index}`,
            file,
            source: 'movement-excel-row',
            status: 'ready',
            scan,
            match: transaction.matches.length === 1
              ? transaction.matches[0]
              : transaction.suggestedMatches?.length === 1
                ? transaction.suggestedMatches[0]
                : undefined,
            amount: transaction.amount,
            paymentDate: transaction.paymentDate,
            description: transaction.description,
            suggestedByAmount: transaction.matches.length === 0 && transaction.suggestedMatches?.length === 1,
            movementProofUrl: result.proofUrl,
            movementProofPublicId: result.proofPublicId,
            movementSourceType: 'BANK_MOVEMENT',
            movementRowData: transaction.rawColumns,
            matchConfidence: transaction.matchConfidence,
            matchReason: transaction.matchReason,
            rowNumber: transaction.rowNumber,
            movementReference: transaction.movementReference,
            duplicateMovementReference: transaction.duplicateMovementReference,
            duplicateMessage: transaction.duplicateMessage,
          };
        });
        this.openBulkReceiptResults(this.sortBulkReceiptsByMatches(receipts));
        this.msg.add({
          severity: receipts.length ? 'success' : 'warn',
          summary: receipts.length ? 'Movimientos cargados' : 'Sin ingresos',
          detail: receipts.length
            ? `${receipts.length} ingreso(s) encontrado(s). Revisa y confirma cada sugerencia.`
            : 'No se encontraron ingresos con Tipo C para registrar.',
        });
      },
      error: err => {
        const message = err.error?.message || 'Intenta nuevamente con el Excel de movimientos.';
        this.openBulkReceiptResults([{
          id: `movement-excel-error-${Date.now()}`,
          file,
          source: 'movement-excel',
          status: 'error',
          error: message,
          description: 'Excel de movimientos',
        }]);
        this.msg.add({
          severity: 'error',
          summary: 'No se pudieron cargar los movimientos',
          detail: message,
        });
        this.importingMovements = false;
        this.showMovementLoading = false;
      },
      complete: () => {
        this.importingMovements = false;
        this.showMovementLoading = false;
      },
    });
  }

  private async processBulkQueue() {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const periodId = this.period?.id;
    if (this.bulkProcessing || !periodId) return;
    this.bulkProcessing = true;
    let processedCount = 0;
    let errorCount = 0;
    try {
      // Cada comprobante viaja en su propia petición. Solo mantenemos unas
      // pocas solicitudes activas para no saturar el servicio OCR.
      while (true) {
        const queuedReceipts = this.bulkReceipts
          .filter(receipt => receipt.status === 'queued')
          .slice(0, MAX_BULK_OCR_RECEIPTS);
        if (!queuedReceipts.length) break;

        let nextIndex = 0;
        const workerCount = Math.min(OCR_REQUEST_CONCURRENCY, queuedReceipts.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (nextIndex < queuedReceipts.length) {
            const receipt = queuedReceipts[nextIndex++];
            receipt.status = 'scanning';
            receipt.error = undefined;
            try {
              await this.scanReceipt(receipt, periodId);
            } catch (err: any) {
              receipt.status = 'error';
              receipt.error = err.error?.message || err.message || 'No se pudo leer el comprobante.';
              errorCount += 1;
            }
            processedCount += 1;
          }
        });
        await Promise.all(workers);

        this.bulkReceipts = this.sortBulkReceiptsByMatches(this.bulkReceipts);
      }
    } finally {
      this.bulkReceipts = this.sortBulkReceiptsByMatches(this.bulkReceipts);
      this.bulkProcessing = false;
      if (processedCount > 0) {
        this.bulkReadCompletedCount = processedCount - errorCount;
        this.bulkReadErrorCount = errorCount;
        this.showBulkReadComplete = true;
      }
    }
  }

  private openBulkReceiptResults(receipts: BulkReceipt[]) {
    this.bulkReceipts = receipts;
    this.showMovementLoading = false;
    this.showBulkUpload = false;
    setTimeout(() => {
      this.showBulkUpload = true;
    });
  }

  private sortBulkReceiptsByMatches(receipts: BulkReceipt[]): BulkReceipt[] {
    return receipts
      .map((receipt, index) => ({ receipt, index }))
      .sort((first, second) => {
        const firstHasMatch = this.hasBulkReceiptMatch(first.receipt);
        const secondHasMatch = this.hasBulkReceiptMatch(second.receipt);
        if (firstHasMatch !== secondHasMatch) return firstHasMatch ? -1 : 1;
        return first.index - second.index;
      })
      .map(item => item.receipt);
  }

  private hasBulkReceiptMatch(receipt: BulkReceipt): boolean {
    return !!receipt.match ||
      !!receipt.manualMatch ||
      (receipt.scan?.matches?.length || 0) > 0 ||
      (receipt.scan?.suggestedMatches?.length || 0) > 0;
  }

  private async scanReceipt(receipt: BulkReceipt, periodId: string) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const scan = await firstValueFrom(this.svc.scanPaymentProof(receipt.file, periodId));
    if (scan.success === false) throw new Error(scan.error || 'No se pudo leer el comprobante.');
    this.applyReceiptScan(receipt, scan);
  }

  private applyReceiptScan(receipt: BulkReceipt, scan: OcrScanResult) {
    receipt.scan = scan;
    receipt.match = scan.matches.length === 1 ? scan.matches[0] : undefined;
    receipt.suggestedByAmount = false;
    if (!receipt.match && scan.suggestedMatches?.length === 1) {
      receipt.match = scan.suggestedMatches[0];
      receipt.suggestedByAmount = true;
    }
    receipt.amount = this.readOcrAmount(scan.extractedData.amount);
    receipt.paymentDate = this.toIsoDate(scan.extractedData.date);
    receipt.error = undefined;
    receipt.showManualAssignment = false;
    receipt.manualPeriodId = undefined;
    receipt.manualPeriod = undefined;
    receipt.manualPaymentId = undefined;
    receipt.manualMatch = undefined;
    receipt.status = 'ready';
  }

  retryReceiptOcr(receipt: BulkReceipt) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (receipt.status === 'scanning' || receipt.status === 'confirming' || receipt.status === 'confirmed') return;
    if (receipt.source === 'movement-pdf' || receipt.source === 'movement-row' || receipt.source === 'movement-excel' || receipt.source === 'movement-excel-row') {
      this.retryMovementImport();
      return;
    }
    const periodId = this.period?.id;
    if (!periodId) return;
    receipt.status = 'scanning';
    receipt.error = undefined;
    void this.scanReceipt(receipt, periodId).catch((err: any) => {
      receipt.status = 'error';
      receipt.error = err.error?.message || err.message || 'No se pudo leer el comprobante.';
      this.msg.add({ severity: 'error', summary: 'OCR falló', detail: receipt.error });
    });
  }

  retryMovementImport() {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (this.bulkReceipts.some(item => item.source === 'movement-excel' || item.source === 'movement-excel-row')) {
      if (!this.movementExcelFile) {
        this.msg.add({ severity: 'warn', summary: 'Excel no disponible', detail: 'Vuelve a seleccionar el Excel de movimientos.' });
        return;
      }
      this.importMovementExcel(this.movementExcelFile);
      return;
    }
    if (!this.movementPdfFile) {
      this.msg.add({ severity: 'warn', summary: 'PDF no disponible', detail: 'Vuelve a seleccionar el PDF de movimientos.' });
      return;
    }
    this.importMovementPdf(this.movementPdfFile);
  }

  removeBulkReceipt(receipt: BulkReceipt) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (receipt.status === 'scanning' || receipt.status === 'confirming') return;
    const remove = () => {
      this.bulkReceipts = this.bulkReceipts.filter(item => item !== receipt);
      if (!this.bulkReceipts.some(item => item.movementProofUrl || item.movementProofPublicId)) {
        this.movementPdfFile = null;
        this.movementExcelFile = null;
      }
    };
    if (receipt.status === 'confirmed') {
      this.confirm.confirm({
        header: 'Quitar comprobante',
        message: 'Este pago ya fue registrado. Solo se quitará de esta lista, no se eliminará el pago ni el archivo guardado.',
        icon: 'pi pi-info-circle',
        acceptLabel: 'Quitar de la lista',
        rejectLabel: 'Cancelar',
        accept: remove,
      });
      return;
    }
    remove();
  }

  private readOcrAmount(value: unknown): number | undefined {
    const amount = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[$\s]/g, '').replace(',', '.'));
    return Number.isFinite(amount) && amount > 0 ? amount : undefined;
  }

  private toIsoDate(value: unknown): string | undefined {
    const date = String(value || '').trim();
    const slash = date.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
    if (slash) return `${slash[3]}-${slash[2].padStart(2, '0')}-${slash[1].padStart(2, '0')}`;
    return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
  }

  isReceiptDateInPeriod(receipt: BulkReceipt): boolean {
    const period = receipt.manualPeriod || this.period;
    return !!period && !!receipt.paymentDate &&
      receipt.paymentDate.slice(0, 7) === `${period.year}-${String(period.month).padStart(2, '0')}`;
  }

  canConfirmReceipt(receipt: BulkReceipt): boolean {
    const match = this.receiptMatch(receipt);
    return !receipt.duplicateMovementReference && !!match && match.paymentStatus !== 'PAID' && !!receipt.amount &&
      receipt.status === 'ready' && this.receiptPaymentAmountAllowed(receipt);
  }

  receiptMatch(receipt: BulkReceipt): OcrOwnerMatch | undefined {
    return receipt.manualMatch || receipt.match;
  }

  receiptTargetPeriod(receipt: BulkReceipt): CondoExpensePeriod | null {
    return receipt.manualPeriod || this.period;
  }

  receiptTitle(receipt: BulkReceipt): string {
    if (receipt.source === 'movement-pdf') return 'PDF de movimientos';
    if (receipt.source === 'movement-row') return `Movimiento: ${receipt.description || 'Ingreso detectado'}`;
    if (receipt.source === 'movement-excel') return 'Excel de movimientos';
    if (receipt.source === 'movement-excel-row') return `Fila ${receipt.rowNumber || 'Excel'}: ${receipt.description || 'Ingreso detectado'}`;
    return receipt.file.name;
  }

  receiptSubtitle(receipt: BulkReceipt): string {
    if (receipt.source === 'movement-pdf') return receipt.file.name;
    if (receipt.source === 'movement-row' || receipt.source === 'movement-excel-row') {
      const amount = Number(receipt.amount || 0).toFixed(2);
      return `${receipt.paymentDate || 'Sin fecha'} · $${amount}`;
    }
    return `${(receipt.file.size / 1024).toFixed(1)} KB`;
  }

  canPreviewReceipt(receipt: BulkReceipt): boolean {
    if (receipt.source === 'movement-excel' || receipt.source === 'movement-excel-row') return false;
    return !!receipt.file || !!receipt.movementProofUrl;
  }

  get filteredBulkReceipts(): BulkReceipt[] {
    const search = this.bulkReceiptSearch.trim().toLowerCase();
    if (!search) return this.bulkReceipts;
    return this.bulkReceipts.filter(receipt => this.bulkReceiptSearchText(receipt).includes(search));
  }

  private bulkReceiptSearchText(receipt: BulkReceipt): string {
    const candidates = this.receiptCandidateMatches(receipt)
      .map(match => `${match.owner.apartmentNumber} ${match.owner.fullName}`)
      .join(' ');
    return [
      this.receiptTitle(receipt),
      receipt.description,
      receipt.paymentDate,
      receipt.amount,
      receipt.movementReference,
      receipt.matchReason,
      receipt.duplicateMessage,
      candidates,
    ].filter(value => value !== undefined && value !== null)
      .join(' ')
      .toLowerCase();
  }

  receiptCandidateMatches(receipt: BulkReceipt): OcrOwnerMatch[] {
    const candidates = [
      receipt.match,
      receipt.manualMatch,
      ...(receipt.scan?.matches || []),
      ...(receipt.scan?.suggestedMatches || []),
    ].filter(Boolean) as OcrOwnerMatch[];
    const seen = new Set<string>();
    return candidates.filter(match => {
      if (seen.has(match.paymentId)) return false;
      seen.add(match.paymentId);
      return true;
    });
  }

  get selectedReceiptCandidateMatches(): OcrOwnerMatch[] {
    return this.selectedCandidateReceipt
      ? this.receiptCandidateMatches(this.selectedCandidateReceipt)
      : [];
  }

  openReceiptCandidateMatches(receipt: BulkReceipt) {
    if (!this.receiptCandidateMatches(receipt).length) return;
    this.selectedCandidateReceipt = receipt;
    this.showCandidateMatchesDialog = true;
  }

  selectCandidateFromDialog(match: OcrOwnerMatch) {
    if (!this.selectedCandidateReceipt) return;
    this.selectReceiptCandidate(this.selectedCandidateReceipt, match);
    this.showCandidateMatchesDialog = false;
  }

  selectReceiptCandidate(receipt: BulkReceipt, match: OcrOwnerMatch) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    if (receipt.status !== 'ready' || receipt.duplicateMovementReference) return;
    receipt.match = match;
    receipt.manualMatch = undefined;
    receipt.manualPaymentId = undefined;
    receipt.showManualAssignment = false;
    receipt.suggestedByAmount = (receipt.scan?.matches || []).every(item => item.paymentId !== match.paymentId);
  }

  isReceiptCandidateSelected(receipt: BulkReceipt, match: OcrOwnerMatch): boolean {
    return this.receiptMatch(receipt)?.paymentId === match.paymentId;
  }

  candidateButtonLabel(match: OcrOwnerMatch): string {
    const pending = Math.max(0, Number(match.totalDue || 0) - Number(match.amountPaid || 0));
    return `${this.unitDisplay(match.owner.apartmentNumber)} · ${match.owner.fullName} · Pendiente $${pending.toFixed(2)}`;
  }

  candidateCountLabel(receipt: BulkReceipt): string {
    const count = this.receiptCandidateMatches(receipt).length;
    if (!count) return 'Sin coincidencias';
    return count === 1 ? '1 coincidencia' : `${count} coincidencias`;
  }

  candidatePaymentPending(match: OcrOwnerMatch): number {
    return Math.max(0, Number(match.totalDue || 0) - Number(match.amountPaid || 0));
  }

  receiptStatusSeverity(receipt: BulkReceipt): TagSeverity {
    if (receipt.status === 'confirmed') return 'success';
    if (receipt.status === 'error' || receipt.duplicateMovementReference) return 'danger';
    if (receipt.status === 'scanning' || receipt.status === 'confirming') return 'info';
    if (this.receiptMatch(receipt)) return 'success';
    if (this.receiptCandidateMatches(receipt).length > 1) return 'warning';
    return 'secondary';
  }

  receiptStatusText(receipt: BulkReceipt): string {
    if (receipt.status === 'confirmed') return 'Registrado';
    if (receipt.status === 'confirming') return 'Registrando';
    if (receipt.status === 'scanning') return 'Leyendo';
    if (receipt.status === 'error') return 'Error';
    if (receipt.duplicateMovementReference) return 'Duplicado';
    if (this.receiptMatch(receipt)) return 'Con destino';
    if (this.receiptCandidateMatches(receipt).length > 1) return 'Varias coincidencias';
    return 'Sin destino';
  }

  receiptReadDate(receipt: BulkReceipt): string {
    return receipt.paymentDate || String(receipt.scan?.extractedData?.date || '');
  }

  pendingAmount(receipt: BulkReceipt): number {
    const match = this.receiptMatch(receipt);
    return match ? Math.max(0, match.totalDue - match.amountPaid) : 0;
  }

  receiptPayment(receipt: BulkReceipt): AliquotPayment | undefined {
    const match = this.receiptMatch(receipt);
    const targetPeriod = this.receiptTargetPeriod(receipt);
    return match ? targetPeriod?.payments?.find(payment => payment.id === match.paymentId) : undefined;
  }

  receiptOwnerMoraAvailable(receipt: BulkReceipt): number {
    return Number(this.receiptPayment(receipt)?.owner?.moraAmount || 0);
  }

  receiptEnteredPaymentAmount(receipt: BulkReceipt): number {
    return Number(receipt.amount || 0);
  }

  receiptMoraToApply(receipt: BulkReceipt): number {
    return Math.min(this.receiptEnteredPaymentAmount(receipt), this.receiptOwnerMoraAvailable(receipt));
  }

  receiptFinalMoraAfterPayment(receipt: BulkReceipt): number {
    return Math.max(0, this.receiptOwnerMoraAvailable(receipt) - this.receiptMoraToApply(receipt));
  }

  receiptTargetPeriodClosed(receipt: BulkReceipt): boolean {
    return this.receiptTargetPeriod(receipt)?.status === 'CLOSED';
  }

  receiptAmountForCurrentPeriod(receipt: BulkReceipt): number {
    if (this.receiptTargetPeriodClosed(receipt)) return 0;
    return Math.min(
      Math.max(0, this.receiptEnteredPaymentAmount(receipt) - this.receiptMoraToApply(receipt)),
      this.pendingAmount(receipt)
    );
  }

  receiptHasMoraPriority(receipt: BulkReceipt): boolean {
    return this.receiptOwnerMoraAvailable(receipt) > 0;
  }

  receiptPaymentAmountAllowed(receipt: BulkReceipt): boolean {
    return this.receiptEnteredPaymentAmount(receipt) > 0;
  }

  periodLabel(period: CondoExpensePeriod): string {
    const concept = period.period_concept || period.periodConcept || 'Extraordinaria';
    const suffix = this.periodType(period) === 'EXTRAORDINARY' ? ` · ${concept}` : '';
    return `${MONTHS[period.month - 1]} ${period.year}${suffix}`;
  }

  periodType(period: CondoExpensePeriod): CondoPeriodType {
    return period.period_type || period.periodType || 'REGULAR';
  }

  get manualPeriodOptions() {
    const periods = [
      ...(this.period && this.period.status !== 'CLOSED' ? [this.period] : []),
      ...this.manualPeriods,
    ];
    const uniquePeriods = periods.filter((period, index, list) =>
      !!period && list.findIndex(item => item.id === period.id) === index
    );
    return uniquePeriods.map(period => ({
      id: period.id,
      label: this.periodLabel(period),
      month: period.month,
      year: period.year,
    }));
  }

  manualPaymentOptions(receipt: BulkReceipt) {
    return [...(receipt.manualPeriod?.payments || [])]
      .sort((first, second) =>
        String(first.owner?.apartmentNumber || '').localeCompare(
          String(second.owner?.apartmentNumber || ''),
          'es',
          { numeric: true, sensitivity: 'base' },
        ),
      )
      .map(payment => ({
        id: payment.id,
        label: `${payment.owner?.apartmentNumber || '—'} — ${payment.owner?.fullName || 'Propietario'}`,
        apartmentNumber: payment.owner?.apartmentNumber || '',
        fullName: payment.owner?.fullName || '',
        disabled: payment.status === 'PAID',
      }));
  }

  openManualAssignment(receipt: BulkReceipt) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    receipt.showManualAssignment = true;
    if (receipt.status === 'error') receipt.status = 'ready';
    this.selectCurrentPeriodForReceipt(receipt);
    if (this.manualPeriods.length || this.loadingManualPeriods) return;
    this.loadingManualPeriods = true;
    this.svc.getPeriods().subscribe({
      next: periods => { this.manualPeriods = periods.filter(p => p.status !== 'CLOSED'); this.loadingManualPeriods = false; },
      error: () => { this.loadingManualPeriods = false; receipt.error = 'No se pudieron cargar los períodos.'; },
    });
  }

  private selectCurrentPeriodForReceipt(receipt: BulkReceipt) {
    if (!this.period || receipt.manualPeriodId) return;
    receipt.manualPeriodId = this.period.id;
    receipt.manualPeriod = this.period;
    receipt.manualPaymentId = undefined;
    receipt.manualMatch = undefined;
  }

  onManualPeriodSelected(receipt: BulkReceipt) {
    receipt.manualPaymentId = undefined;
    receipt.manualMatch = undefined;
    receipt.manualPeriod = undefined;
    if (!receipt.manualPeriodId) return;
    if (receipt.manualPeriodId === this.period?.id) {
      receipt.manualPeriod = this.period;
      return;
    }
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
      owner: { id: payment.ownerId, fullName: payment.owner?.fullName || 'Propietario', apartmentNumber: payment.owner?.apartmentNumber || '—' },
    };
  }

  ocrConfidence(receipt: BulkReceipt): number | null {
    const confidence = receipt.scan?.extractedData.confidence_score;
    return typeof confidence === 'number' ? confidence : null;
  }

  confirmReceipt(receipt: BulkReceipt) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const match = this.receiptMatch(receipt);
    const targetPeriod = receipt.manualPeriod || this.period;
    if (!targetPeriod || !match || !this.canConfirmReceipt(receipt)) return;
    this.pendingReceiptForBilling = receipt;
    this.ocrBillingData = undefined;
    this.ocrBillingValid = true;
    this.showOcrBillingDialog = true;
  }

  confirmReceiptWithBilling() {
    if (!this.pendingReceiptForBilling || !this.ocrBillingValid) return;
    const receipt = this.pendingReceiptForBilling;
    this.showOcrBillingDialog = false;
    this.persistReceipt(receipt, this.ocrBillingData);
  }

  onOcrBillingDataChange(data: BillingDataPayload) {
    this.ocrBillingData = data;
  }

  private persistReceipt(receipt: BulkReceipt, billingData?: BillingDataPayload) {
    if (!this.can(this.periodDetailPermissions.scanOcr)) return;
    const match = this.receiptMatch(receipt);
    if (!match || !receipt.amount || !receipt.paymentDate) return;
    receipt.status = 'confirming';
    const hasMovementProof = !!receipt.movementProofUrl && !!receipt.movementProofPublicId;
    this.svc.confirmOcrPayment(match.paymentId, hasMovementProof ? null : receipt.file, {
      amount: receipt.amount,
      paymentDate: receipt.paymentDate,
      ocrSenderName: receipt.scan?.extractedData.sender_name,
      ocrBank: receipt.scan?.extractedData.bank,
      movementProofUrl: receipt.movementProofUrl,
      movementProofPublicId: receipt.movementProofPublicId,
      movementSourceType: receipt.movementSourceType,
      movementRowData: receipt.movementRowData,
      billingData,
    }).subscribe({
      next: () => {
        receipt.status = 'confirmed';
        this.loadPeriod(this.period!.id);
        this.msg.add({ severity: 'success', summary: 'Pago registrado', detail: this.unitDisplay(match.owner.apartmentNumber, false) });
      },
      error: err => {
        receipt.status = 'ready';
        receipt.error = err.error?.message || 'No se pudo guardar el pago.';
        this.msg.add({ severity: 'error', summary: 'No se registró el pago', detail: receipt.error });
      },
    });
  }

  // ── Payment ──────────────────────────────────────────────
  openPaymentDialog(payment: AliquotPayment) {
    if (!this.canRegisterPayment) return;
    this.selectedPayment = payment;
    this.selectedFile = null;
    this.paymentBillingData = undefined;
    this.paymentBillingValid = true;
    this.paymentForm.reset({
      paymentMonth: this.period ? `${this.period.year}-${String(this.period.month).padStart(2, '0')}` : '',
    });
    this.showPaymentDialog = true;
  }

  registerPayment() {
    if (!this.canRegisterPayment) return;
    if (!this.selectedPayment || this.paymentForm.invalid || !this.paymentAmountAllowed) return;
    this.saving = true;
    this.uploadingProof = !!this.selectedFile;
    const { amountPaid, paymentDate, paymentMonth, notes } = this.paymentForm.value;
    const dateStr = paymentDate instanceof Date
      ? paymentDate.toISOString().split('T')[0]
      : String(paymentDate);

    this.svc.registerPayment(this.selectedPayment.id, {
      amountPaid: amountPaid!,
      paymentDate: dateStr,
      paymentMonth: paymentMonth!,
      notes: notes ?? undefined,
      file: this.selectedFile,
      billingData: this.paymentBillingData,
    }).subscribe({
      next: result => this.finishPaymentRegistration(!!this.selectedFile, result?.paymentTransactionId),
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.saving = false;
        this.uploadingProof = false;
      },
    });
  }

  onPaymentBillingDataChange(data: BillingDataPayload) {
    this.paymentBillingData = data;
  }

  private finishPaymentRegistration(withProof: boolean, transactionId?: string) {
    this.msg.add({
      severity: 'success', summary: 'Pago registrado',
      detail: withProof ? 'Comprobante subido correctamente.' : '',
    });
    this.showPaymentDialog = false;
    this.saving = false;
    this.uploadingProof = false;
    this.selectedFile = null;
    this.registeredPaymentTransactionId = transactionId || '';
    this.showPaymentSuccessDialog = true;
    this.loadPeriod(this.period!.id);
  }

  downloadNewPaymentReceipt() {
    if (!this.registeredPaymentTransactionId) return;
    this.downloadingNewPaymentReceipt = true;
    this.svc.downloadPaymentTransactionPdf(this.registeredPaymentTransactionId).subscribe({
      next: blob => {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `comprobante-pago-${this.registeredPaymentTransactionId}.pdf`;
        anchor.click();
        URL.revokeObjectURL(url);
        this.showPaymentSuccessDialog = false;
        this.downloadingNewPaymentReceipt = false;
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el comprobante', detail: err.error?.message || 'Intenta nuevamente.' });
        this.downloadingNewPaymentReceipt = false;
      },
    });
  }

  // ── Proof Upload ─────────────────────────────────────────
  openProofPreview(payment: AliquotPayment) {
    if (!payment.proofUrl) return;
    this.selectedPayment = payment;
    this.openProofPreviewUrl(payment.proofUrl);
  }

  openProofPreviewUrl(url: string) {
    this.revokeProofPreviewObjectUrl();
    this.proofPreviewUrl = url;
    this.proofPreviewIsPdf = this.isPdfUrl(url);
    this.proofPreviewResource = this.sanitizer.bypassSecurityTrustResourceUrl(url);
    this.showProofPreview = true;
  }

  openBulkReceiptPreview(receipt: BulkReceipt) {
    if (receipt.movementProofUrl) {
      this.openProofPreviewUrl(receipt.movementProofUrl);
      return;
    }
    if (!receipt.file) return;
    this.revokeProofPreviewObjectUrl();
    const url = URL.createObjectURL(receipt.file);
    this.proofPreviewObjectUrl = url;
    this.proofPreviewUrl = url;
    this.proofPreviewIsPdf = this.fileLooksPdf(receipt.file);
    this.proofPreviewResource = this.proofPreviewIsPdf
      ? this.sanitizer.bypassSecurityTrustResourceUrl(url)
      : null;
    this.showProofPreview = true;
  }

  clearProofPreview() {
    this.revokeProofPreviewObjectUrl();
    this.proofPreviewUrl = '';
    this.proofPreviewResource = null;
    this.proofPreviewIsPdf = false;
  }

  openMoraProofs(payment: AliquotPayment) {
    this.selectedMoraProofPayment = payment;
    this.showMoraProofsDialog = true;
    this.ensurePaymentDetails(payment);
  }

  openPaymentRecords(payment: AliquotPayment) {
    this.selectedPaymentRecordsPayment = payment;
    this.showPaymentRecordsDialog = true;
    this.ensurePaymentDetails(payment);
  }

  paymentRecordCount(payment: AliquotPayment): number {
    return Number(payment.paymentRecordsCount ?? payment.paymentRecords?.length ?? 0);
  }

  moraProofCount(payment: AliquotPayment): number {
    return Number(payment.moraPaymentProofsCount ?? payment.moraPaymentProofs?.length ?? 0);
  }

  private ensurePaymentDetails(payment: AliquotPayment) {
    const paymentRecordsLoaded = (payment.paymentRecords?.length || 0) >= this.paymentRecordCount(payment);
    const moraProofsLoaded = (payment.moraPaymentProofs?.length || 0) >= this.moraProofCount(payment);
    if (paymentRecordsLoaded && moraProofsLoaded) return;

    this.loadingPaymentDetailsId = payment.id;
    this.svc.getPayment(payment.id).subscribe({
      next: detail => {
        this.mergePaymentDetail(detail);
        this.loadingPaymentDetailsId = '';
      },
      error: err => {
        this.loadingPaymentDetailsId = '';
        this.msg.add({ severity: 'error', summary: 'No se cargó el detalle', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  private mergePaymentDetail(detail: AliquotPayment) {
    if (this.period?.payments?.length) {
      const index = this.period.payments.findIndex(payment => payment.id === detail.id);
      if (index >= 0) {
        this.period.payments[index] = { ...this.period.payments[index], ...detail };
      }
    }
    if (this.selectedPaymentRecordsPayment?.id === detail.id) {
      this.selectedPaymentRecordsPayment = { ...this.selectedPaymentRecordsPayment, ...detail };
    }
    if (this.selectedMoraProofPayment?.id === detail.id) {
      this.selectedMoraProofPayment = { ...this.selectedMoraProofPayment, ...detail };
    }
    if (this.selectedPayment?.id === detail.id) {
      this.selectedPayment = { ...this.selectedPayment, ...detail };
    }
  }

  openPaymentRecordProof(record: AliquotPaymentRecord) {
    if (!record.proofUrl) return;
    if (record.sourceType === 'BANK_MOVEMENT') {
      window.open(record.proofUrl, '_blank', 'noopener');
      return;
    }
    this.openProofPreviewUrl(record.proofUrl);
  }

  confirmDeletePaymentRecord(record: AliquotPaymentRecord) {
    if (!this.canDeletePaymentRecords || !this.selectedPaymentRecordsPayment) return;
    this.confirm.confirm({
      header: 'Eliminar registro de pago',
      icon: 'pi pi-exclamation-triangle',
      message: this.deletePaymentRecordMessage(record),
      acceptLabel: 'Eliminar',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-danger',
      accept: () => this.deletePaymentRecord(record),
    });
  }

  deletePaymentRecord(record: AliquotPaymentRecord) {
    if (!this.canDeletePaymentRecords || !this.period || !this.selectedPaymentRecordsPayment) return;
    this.deletingPaymentRecordId = record.id;
    const paymentId = this.selectedPaymentRecordsPayment.id;
    this.svc.deletePaymentRecord(record.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Registro eliminado', detail: this.money(record.amount) });
        const payment = this.selectedPaymentRecordsPayment;
        if (payment?.id === paymentId) {
          payment.paymentRecords = (payment.paymentRecords || []).filter(item => item.id !== record.id);
          payment.amountPaid = Math.max(0, Number(payment.amountPaid || 0) - Number(record.amountForPeriod || 0));
        }
        this.deletingPaymentRecordId = '';
        this.loadPeriod(this.period!.id, false);
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se eliminó el registro', detail: err.error?.message || 'Intenta nuevamente.' });
        this.deletingPaymentRecordId = '';
      },
    });
  }

  paymentRecordLabel(record: AliquotPaymentRecord): string {
    return record.sourceType === 'BANK_MOVEMENT' ? 'Movimiento bancario' :
      record.sourceType === 'OCR' ? 'OCR' :
      record.sourceType === 'PROOF' ? 'Comprobante' : 'Manual';
  }

  recordMoraPeriods(record: AliquotPaymentRecord): ResidentAppliedMoraPeriod[] {
    return record.appliedMoraPeriods || [];
  }

  moraPeriodLabel(period: ResidentAppliedMoraPeriod): string {
    if (period.debtMonth && period.debtYear) return this.formatSpanishPeriodDate(period.debtMonth, period.debtYear);
    return 'Mora sin período asociado';
  }

  private deletePaymentRecordMessage(record: AliquotPaymentRecord): string {
    const moraPeriods = this.recordMoraPeriods(record);
    const appliedToPeriod = Number(record.amountForPeriod || 0);
    const appliedToMora = Number(record.amountForMora || 0);
    const base = `Se eliminará el pago registrado por ${this.money(record.amount)}.`;
    const periodText = appliedToPeriod > 0.01
      ? ` Incluye ${this.money(appliedToPeriod)} aplicado al período actual.`
      : '';
    const moraText = appliedToMora > 0.01
      ? moraPeriods.length
        ? ` También se eliminarán ${moraPeriods.length} aplicación(es) de mora: ${moraPeriods.map(p => `${this.moraPeriodLabel(p)} (${this.money(p.amount)})`).join(', ')}.`
        : ` También se eliminará ${this.money(appliedToMora)} aplicado a mora.`
      : '';
    return `${base}${periodText}${moraText} Esta acción revertirá los saldos asociados. ¿Deseas continuar?`;
  }

  private money(value?: number | null): string {
    return `$${Number(value || 0).toFixed(2)}`;
  }

  moraProofPeriodLabel(proof: MoraPaymentProof): string {
    if (proof.debtMonth && proof.debtYear) return this.formatSpanishPeriodDate(proof.debtMonth, proof.debtYear);
    if (this.selectedMoraProofPayment?.period) {
      return this.formatSpanishPeriodDate(
        this.selectedMoraProofPayment.period.month,
        this.selectedMoraProofPayment.period.year
      );
    }
    if (this.period) return this.formatSpanishPeriodDate(this.period.month, this.period.year);
    return 'Mora sin período asociado';
  }

  formatSpanishDate(value?: string | Date | null): string {
    if (!value) return '—';
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return this.formatSpanishDateParts(value.getDate(), value.getMonth() + 1, value.getFullYear());
    }
    const dateText = String(value);
    const iso = dateText.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return this.formatSpanishDateParts(Number(iso[3]), Number(iso[2]), Number(iso[1]));

    const parsed = new Date(dateText);
    if (Number.isNaN(parsed.getTime())) return '—';
    return this.formatSpanishDateParts(parsed.getDate(), parsed.getMonth() + 1, parsed.getFullYear());
  }

  private formatSpanishPeriodDate(month: number, year: number): string {
    return this.formatSpanishDateParts(1, month, year);
  }

  private formatSpanishDateParts(day: number, month: number, year: number): string {
    const monthName = MONTHS[month - 1]?.toLowerCase() || '';
    return `${String(day).padStart(2, '0')}-${monthName}-${year}`;
  }

  confirmDeleteMoraProof(proof: MoraPaymentProof) {
    if (!this.canDeletePaymentRecords || !this.selectedMoraProofPayment) return;
    const linkedPaymentText = proof.aliquotPaymentRecordId
      ? ' Se eliminará el pago registrado que originó este abono y todas las moras aplicadas con ese mismo pago.'
      : ' Si el comprobante cubrió varios períodos de mora, se eliminarán todos los abonos de ese mismo comprobante.';
    this.confirm.confirm({
      header: 'Eliminar abono a mora',
      icon: 'pi pi-exclamation-triangle',
      message: `Se eliminará el abono de ${this.money(proof.amount)} que saldó ${this.moraProofPeriodLabel(proof)}.${linkedPaymentText} ¿Deseas continuar?`,
      acceptLabel: 'Eliminar',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-danger',
      accept: () => this.deleteMoraProof(proof),
    });
  }

  deleteMoraProof(proof: MoraPaymentProof) {
    if (!this.canDeletePaymentRecords || !this.period || !this.selectedMoraProofPayment) return;
    this.deletingMoraPaymentRecordId = proof.id;
    const request = proof.aliquotPaymentRecordId
      ? this.svc.deletePaymentRecord(proof.aliquotPaymentRecordId)
      : this.svc.deleteMoraPaymentRecord(proof.id);

    request.subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Abono a mora eliminado', detail: this.money(proof.amount) });
        const payment = this.selectedMoraProofPayment;
        if (payment) {
          payment.moraPaymentProofs = (payment.moraPaymentProofs || []).filter(item => item.id !== proof.id);
          payment.amountPaid = Math.max(0, Number(payment.amountPaid || 0) - Number(proof.amount || 0));
        }
        this.deletingMoraPaymentRecordId = '';
        this.loadPeriod(this.period!.id, false);
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se eliminó el abono', detail: err.error?.message || 'Intenta nuevamente.' });
        this.deletingMoraPaymentRecordId = '';
      },
    });
  }

  pendingProofRecordId(payment: AliquotPayment | null): string | undefined {
    return payment?.paymentRecords?.find(record => !record.proofUrl)?.id;
  }

  isPdfProof(): boolean {
    return this.proofPreviewIsPdf || this.isPdfUrl(this.proofPreviewUrl);
  }

  private isPdfUrl(url: string): boolean {
    return /\.pdf(?:$|[?#])/i.test(url) || /\/raw\/upload\//i.test(url);
  }

  private fileLooksPdf(file: File): boolean {
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  }

  private revokeProofPreviewObjectUrl() {
    if (!this.proofPreviewObjectUrl) return;
    URL.revokeObjectURL(this.proofPreviewObjectUrl);
    this.proofPreviewObjectUrl = null;
  }

  openProofDialog(payment: AliquotPayment) {
    if (!this.can(this.periodDetailPermissions.upload)) return;
    this.selectedPayment = payment;
    this.selectedFile = null;
    this.showProofDialog = true;
  }

  onFileSelect(event: Event) {
    const input = event.target as HTMLInputElement;
    if (input.files?.[0]) this.selectedFile = input.files[0];
  }

  onDragOver(event: DragEvent) { event.preventDefault(); }
  onDrop(event: DragEvent) {
    event.preventDefault();
    const file = event.dataTransfer?.files?.[0];
    if (file) this.selectedFile = file;
  }

  clearFile() { this.selectedFile = null; }

  uploadProof() {
    if (!this.can(this.periodDetailPermissions.upload)) return;
    if (!this.selectedPayment || !this.selectedFile) return;
    this.uploadingProof = true;
    this.svc.uploadProof(this.selectedPayment.id, this.selectedFile, undefined, this.pendingProofRecordId(this.selectedPayment)).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Comprobante subido', detail: 'Estado actualizado automáticamente' });
        this.showProofDialog = false;
        this.uploadingProof = false;
        this.selectedFile = null;
        this.loadPeriod(this.period!.id);
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error al subir', detail: err.error?.message || 'Intenta de nuevo' });
        this.uploadingProof = false;
      },
    });
  }

  deleteProof() {
    if (!this.can(this.periodDetailPermissions.delete)) return;
    if (!this.selectedPayment) return;
    this.deletingProof = true;
    this.svc.deleteProof(this.selectedPayment.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'info', summary: 'Comprobante eliminado', detail: '' });
        this.showProofDialog = false;
        this.deletingProof = false;
        this.loadPeriod(this.period!.id);
      },
      error: () => this.deletingProof = false,
    });
  }

  // ── Extra charge ─────────────────────────────────────────
  openExtraDialog(payment: AliquotPayment) {
    if (!this.canAny([this.periodDetailPermissions.update, this.periodDetailPermissions.delete])) return;
    this.selectedPayment  = payment;
    this.editingExtra     = null;
    this.newExtraAmount   = null;
    this.newExtraNotes    = '';
    this.showExtraDialog  = true;
  }

  addExtra() {
    if (!this.can(this.periodDetailPermissions.update)) return;
    const amount = Number(this.newExtraAmount || 0);
    if (!this.selectedPayment || !this.canManageExtras || amount <= 0 || !this.newExtraNotes.trim()) return;
    this.savingExtra = true;
    this.svc.addPaymentExtra(this.selectedPayment.id, amount, this.newExtraNotes.trim()).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Cargo extra agregado' });
        this.newExtraAmount = null; this.newExtraNotes = '';
        this.savingExtra = false;
        this.loadPeriod(this.period!.id);
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.savingExtra = false;
      },
    });
  }

  startEditExtra(extra: PaymentExtra) {
    if (!this.can(this.periodDetailPermissions.update)) return;
    if (!this.canManageExtras) return;
    this.editingExtra     = extra;
    this.editExtraAmount  = extra.amount;
    this.editExtraNotes   = extra.notes;
  }

  cancelEditExtra() { this.editingExtra = null; }

  saveEditExtra() {
    if (!this.can(this.periodDetailPermissions.update)) return;
    if (!this.canManageExtras || !this.editingExtra || this.editExtraAmount <= 0 || !this.editExtraNotes.trim()) return;
    this.savingExtra = true;
    this.svc.updatePaymentExtra(this.editingExtra.id, this.editExtraAmount, this.editExtraNotes.trim()).subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: 'Cargo extra actualizado' });
        this.editingExtra = null; this.savingExtra = false;
        this.loadPeriod(this.period!.id);
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.savingExtra = false;
      },
    });
  }

  deleteExtra(extra: PaymentExtra) {
    if (!this.can(this.periodDetailPermissions.delete)) return;
    if (!this.canManageExtras) return;
    this.deletingExtra = extra.id;
    this.svc.deletePaymentExtra(extra.id).subscribe({
      next: () => {
        this.msg.add({ severity: 'info', summary: 'Cargo extra eliminado' });
        this.deletingExtra = null;
        // Actualizar en memoria para evitar reload completo
        if (this.selectedPayment) {
          this.selectedPayment = {
            ...this.selectedPayment,
            extras: this.selectedPayment.extras.filter(e => e.id !== extra.id),
          };
          this.loadPeriod(this.period!.id);
        }
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message });
        this.deletingExtra = null;
      },
    });
  }

  downloadPdf(payment: AliquotPayment) {
    if (!this.can(this.periodDetailPermissions.downloadPdf)) return;
    this.svc.downloadPaymentPdf(payment.id).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        const unitSlug = this.unitLabelShort
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unidad';
        const unitNumber = String(payment.owner?.apartmentNumber || 'sin-unidad')
          .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
          .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sin-unidad';
        const month = String(this.period?.month || '').padStart(2, '0');
        a.href = url;
        a.download = `resumen-alicuota-${unitSlug}-${unitNumber}-${this.period?.year || ''}-${month}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
      },
      error: (err) => {
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo descargar la alícuota' });
      },
    });
  }

  // ── Helpers ──────────────────────────────────────────────
  statusSeverity(s: string): TagSeverity {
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

  paymentStatusLabel(s: PaymentStatus): string {
    const map: Record<PaymentStatus, string> = { PENDING: 'Pendiente', PARTIAL: 'Parcial', PAID: 'Pagado', OVERDUE: 'En mora' };
    return map[s];
  }

  expenseCategoryLabel(category: string): string {
    return EXPENSE_CATEGORY_LABELS[category] || category;
  }

  paymentStatusSeverity(s: PaymentStatus): TagSeverity {
    const map: Record<PaymentStatus, TagSeverity> = { PENDING: 'warning', PARTIAL: 'info', PAID: 'success', OVERDUE: 'danger' };
    return map[s];
  }
}
