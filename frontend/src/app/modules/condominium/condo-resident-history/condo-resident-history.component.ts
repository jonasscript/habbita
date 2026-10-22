import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { ButtonModule } from 'primeng/button';
import { CalendarModule } from 'primeng/calendar';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { TableModule } from 'primeng/table';
import { TabViewModule } from 'primeng/tabview';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { MessageService } from 'primeng/api';
import { forkJoin, of } from 'rxjs';
import { AuthService } from '../../../core/services/auth.service';
import { CondominiumService } from '../../../shared/models/condominium.service';
import {
  AliquotPaymentTransaction,
  AliquotPaymentRecord,
  CondoConfig,
  CondoOwner,
  DiscountConfiguration,
  PaymentAgreement,
  PaymentAgreementInstallment,
  PaymentTransactionAgreementPeriodApplication,
  ResidentStatement,
  ResidentStatementHistoryRow,
} from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';
import { BillingDataSectionComponent } from '../../../shared/components/billing-data-section/billing-data-section.component';
import { BillingDataPayload } from '../../../shared/models/models';

const MONTHS = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;
type ResidentPaymentTarget = 'MORA' | string;

interface ResidentPaymentApplicationPreview {
  key: string;
  label: string;
  amount: number;
  applied: number;
  detail: string;
}

interface ResidentHistoryViewRow extends ResidentStatementHistoryRow {
  amountImpact: number;
  balanceAfter: number;
}

interface AliquotReportRow extends ResidentStatementHistoryRow {
  paidAmount: number;
  pendingAmount: number;
  netIssuedAmount: number;
  advanceDiscountAmount: number;
  discountConfigurationDiscountAmount: number;
  paidByAdvance: boolean;
  paidByDiscountConfiguration: boolean;
  paidByBalance: boolean;
  paidByAgreement: boolean;
  agreementInitialPaymentAmount: number;
}

interface InitialAgreementAllocation {
  id: string;
  paymentId: string;
  periodId: string;
  amount: number;
  totalAmount?: number | null;
  month?: number | null;
  year?: number | null;
  periodConcept?: string | null;
}

interface PaymentMonthDetail {
  month?: number | null;
  year?: number | null;
  amount: number;
  pendingAmount?: number | null;
  agreementNumber?: string | null;
  installmentNo?: number | null;
  agreementPeriodApplications?: PaymentTransactionAgreementPeriodApplication[];
  balanceId?: string | null;
  initialAgreementAllocations?: InitialAgreementAllocation[];
  application: 'MORA' | 'PERIOD' | 'AGREEMENT' | 'AGREEMENT_INITIAL' | 'BALANCE';
}

@Component({
  selector: 'app-condo-resident-history',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ButtonModule, CalendarModule, DialogModule, DropdownModule,
    InputNumberModule, InputTextModule, InputTextareaModule, TableModule, TabViewModule, TagModule, ToastModule, TooltipModule,
    HasPermissionDirective,
    BillingDataSectionComponent,
  ],
  providers: [MessageService],
  templateUrl: './condo-resident-history.component.html',
  styleUrl: './condo-resident-history.component.css',
})
export class CondoResidentHistoryComponent implements OnInit {
  private svc = inject(CondominiumService);
  private auth = inject(AuthService);
  private msg = inject(MessageService);
  private sanitizer = inject(DomSanitizer);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private requestedOwnerId = '';
  private openPaymentFromNavigation = false;

  readonly permissions = {
    view: 'condo_reports.view',
    downloadPdf: 'condo_reports.download_pdf',
    registerPayment: 'condo_period_detail.register_payment',
    registerPaymentLegacy: 'condo_payments.register_payment',
    uploadPaymentProof: 'condo_period_detail.upload',
    registerMoraPayment: 'condo_morosidad.register_payment',
    sendEmail: 'condo_payments.send_email',
    sendPeriodEmail: 'condo_period_detail.send_email',
    viewAgreements: 'condo_agreements.view',
    manageAgreements: 'condo_agreements.create',
  } as const;
  readonly months = MONTHS;

  config: CondoConfig | null = null;
  owners: CondoOwner[] = [];
  statement: ResidentStatement | null = null;
  paymentTransactions: AliquotPaymentTransaction[] = [];
  ownerAgreements: PaymentAgreement[] = [];
  selectedOwnerId = '';
  loadingOwners = false;
  loadingStatement = false;
  loadingAgreements = false;
  downloadingCertificate = false;
  downloadingRecordId = '';
  emailingRecordId = '';
  savingResidentPayment = false;
  downloadingTransactionReceiptId = '';
  paymentsSearch = '';

  historyDateFrom = '';
  historyDateTo = '';
  historyPeriod = '';
  historyAmountMin: number | null = null;
  historyAmountMax: number | null = null;
  movementType: 'ALL' | 'CHARGE' | 'PAYMENT' | 'MORA' = 'ALL';
  sortBy: 'date' | 'amount' | 'period' | 'type' = 'date';
  sortDir: 'asc' | 'desc' = 'desc';

  selectedMoraTransaction: AliquotPaymentTransaction | null = null;
  showMoraDialog = false;
  loadingPaymentDetails = false;
  showBalanceApplicationsDialog = false;
  selectedBalanceApplications: Array<{ amount: number; month?: number | null; year?: number | null }> = [];
  showInitialAgreementApplicationsDialog = false;
  selectedInitialAgreementAllocations: InitialAgreementAllocation[] = [];
  showAgreementPeriodApplicationsDialog = false;
  selectedAgreementPeriodApplications: PaymentTransactionAgreementPeriodApplication[] = [];
  showBalanceDiscountConfigurationsDialog = false;
  selectedBalanceDiscountConfigurations: NonNullable<AliquotPaymentTransaction['balanceDiscountConfigurationReservations']> = [];
  showDiscountDetailDialog = false;
  loadingDiscountDetail = false;
  selectedDiscountDetail: DiscountConfiguration | null = null;
  selectedAgreementTransaction: AliquotPaymentTransaction | null = null;
  showAgreementDialog = false;
  showAgreementBalanceDialog = false;
  applyingAgreementBalance = false;
  agreementForBalance: PaymentAgreement | null = null;
  agreementAvailableBalance = 0;
  agreementBalanceAmount: number | null = null;
  showAgreementInstallmentDetailDialog = false;
  selectedAgreementInstallment: PaymentAgreementInstallment | null = null;
  selectedAgreementNumber = '';
  showProofDialog = false;
  selectedProofUrl = '';
  selectedProofSafeUrl: SafeResourceUrl | null = null;
  selectedProofTitle = 'Comprobante';
  showResidentPaymentDialog = false;
  showPaymentSuccessDialog = false;
  registeredPaymentTransactionId = '';
  downloadingNewPaymentReceipt = false;
  residentPaymentTarget: ResidentPaymentTarget = '';
  residentPaymentAmount: number | null = null;
  residentPaymentReference = '';
  residentPaymentDate = this.todayIso();
  residentPaymentNotes = '';
  residentPaymentFile: File | null = null;
  residentBillingData: BillingDataPayload | undefined;
  residentBillingValid = true;

  movementOptions = [
    { label: 'Todos', value: 'ALL' },
    { label: 'Cargos', value: 'CHARGE' },
    { label: 'Pagos', value: 'PAYMENT' },
    { label: 'Abonos mora', value: 'MORA' },
  ];
  sortOptions = [
    { label: 'Fecha', value: 'date' },
    { label: 'Monto', value: 'amount' },
    { label: 'Período', value: 'period' },
    { label: 'Tipo', value: 'type' },
  ];
  sortDirOptions = [
    { label: 'Descendente', value: 'desc' },
    { label: 'Ascendente', value: 'asc' },
  ];

  ngOnInit() {
    this.requestedOwnerId = this.route.snapshot.queryParamMap.get('ownerId') || '';
    this.openPaymentFromNavigation = this.route.snapshot.queryParamMap.get('registerPayment') === 'true';
    this.loadOwners();
  }

  get unitLabel(): string {
    return terminologyFromConfig(this.config).unitLabel;
  }

  get unitLabelShort(): string {
    return terminologyFromConfig(this.config).unitLabelShort;
  }

  get ownerOptions() {
    return this.owners.map(owner => ({
      id: owner.id,
      fullName: owner.fullName,
      apartmentNumber: owner.apartmentNumber,
      compactUnit: this.normalizeSearchValue(owner.apartmentNumber),
      searchKey: this.ownerSearchKey(owner),
      label: `${this.unitDisplay(owner.apartmentNumber, true, owner)} - ${this.shortOwnerName(owner.fullName)}`,
    }));
  }

  get canSendPaymentRecordEmail(): boolean {
    return this.auth.hasPermission(this.permissions.sendEmail) ||
      this.auth.hasPermission(this.permissions.sendPeriodEmail);
  }

  get canRegisterResidentPeriodPayment(): boolean {
    return this.auth.hasPermission(this.permissions.registerPayment) ||
      this.auth.hasPermission(this.permissions.registerPaymentLegacy);
  }

  get canRegisterResidentMoraPayment(): boolean {
    return this.auth.hasPermission(this.permissions.registerMoraPayment);
  }

  get canShowResidentPaymentAction(): boolean {
    return this.canRegisterResidentPeriodPayment || this.canRegisterResidentMoraPayment;
  }

  get canViewAgreements(): boolean {
    return this.auth.hasPermission(this.permissions.viewAgreements);
  }

  get canManageAgreements(): boolean {
    return this.auth.hasPermission(this.permissions.manageAgreements);
  }

  get agreementBalanceMaximum(): number {
    return Math.max(0, Math.min(
      Number(this.agreementAvailableBalance || 0),
      Number(this.agreementForBalance?.pendingAmount || 0),
    ));
  }

  get hasOwnerAgreements(): boolean {
    return this.ownerAgreements.length > 0;
  }

  get selectedDebtPeriod() {
    return (this.statement?.debtPeriods || []).find(period => period.paymentId === this.residentPaymentTarget);
  }

  get selectedPaymentTargetLabel(): string {
    if (this.residentPaymentTarget === 'MORA') return 'mora pendiente';
    const period = this.selectedDebtPeriod;
    return period ? `${MONTHS[period.month]} ${period.year}` : 'deuda pendiente';
  }

  get currentAliquotPeriod() {
    const [year, month] = this.todayIso().split('-').map(Number);
    const pendingPeriods = (this.statement?.debtPeriods || [])
      .filter(period => period.status !== 'OVERDUE' && Number(period.pendingAmount || 0) > 0.01)
      .sort((a, b) => (b.year - a.year) || (b.month - a.month));
    return pendingPeriods.find(period => Number(period.year) === year && Number(period.month) === month) ||
      pendingPeriods[0] || null;
  }

  get currentAliquotPendingAmount(): number {
    return Number(this.currentAliquotPeriod?.pendingAmount || 0);
  }

  get payableAgreementInstallments() {
    const firstNextMonth = this.firstDayOfNextMonth();
    return this.ownerAgreements.flatMap(agreement =>
      (agreement.installments || [])
        .filter(installment => agreement.status === 'ACTIVE' &&
          installment.computedStatus !== 'PAID' &&
          String(installment.dueDate).slice(0, 10) < firstNextMonth)
        .map(installment => ({
          agreement,
          installment,
          pendingAmount: Math.max(0, Number(installment.amount || 0) - Number(installment.paidAmount || 0)),
        }))
    ).filter(item => item.pendingAmount > 0.01);
  }

  get payableAgreementAmount(): number {
    return this.roundMoney(this.payableAgreementInstallments.reduce((sum, item) => sum + item.pendingAmount, 0));
  }

  get residentPaymentRecommendedAmount(): number {
    return this.roundMoney(this.payableAgreementAmount + Number(this.statement?.summary.currentMora || 0) + this.currentAliquotPendingAmount);
  }

  get overdueDebtPeriods() {
    return (this.statement?.debtPeriods || []).filter(period => period.status === 'OVERDUE');
  }

  get manualMoraAmount(): number {
    const explicitManualMora = this.statement?.summary.unassignedMoraAmount;
    if (explicitManualMora !== null && explicitManualMora !== undefined) {
      return Math.max(0, Number(explicitManualMora || 0));
    }

    const overdueTotal = this.overdueDebtPeriods
      .reduce((sum, period) => sum + Number(period.pendingAmount || 0), 0);
    return Math.max(0, Number(this.statement?.summary.currentMora || 0) - overdueTotal);
  }

  get hasManualMora(): boolean {
    return this.manualMoraAmount > 0.01;
  }

  get hasOverdueDebt(): boolean {
    return this.overdueDebtPeriods.length > 0;
  }

  get hasCurrentPendingPeriods(): boolean {
    return (this.statement?.debtPeriods || []).some(period => period.status !== 'OVERDUE');
  }

  get hasDebtCertificateBalance(): boolean {
    return this.hasOverdueDebt || this.hasManualMora;
  }

  get debtTabTotal(): number {
    const overdueTotal = this.overdueDebtPeriods
      .reduce((sum, period) => sum + Number(period.pendingAmount || 0), 0);
    return Math.round((overdueTotal + this.manualMoraAmount) * 100) / 100;
  }

  get aliquotReportSummaryLabel(): string {
    if (this.hasOverdueDebt || this.hasManualMora) return 'Con mora';
    if (this.hasCurrentPendingPeriods) return 'Pendiente';
    return 'Al día';
  }

  get aliquotReportSummarySeverity(): TagSeverity {
    if (this.hasOverdueDebt || this.hasManualMora) return 'danger';
    if (this.hasCurrentPendingPeriods) return 'info';
    return 'success';
  }

  get residentPaymentMaxAmount(): number {
    return this.residentPaymentRecommendedAmount;
  }

  get residentPaymentRequiresFile(): boolean {
    return false;
  }

  get residentPaymentValid(): boolean {
    const amount = Number(this.residentPaymentAmount || 0);
    if (amount <= 0 || !this.residentPaymentDate || !this.residentPaymentReference.trim()) return false;
    if (this.residentPaymentRequiresFile && !this.residentPaymentFile) return false;
    return true;
  }

  get residentPaymentPreview(): ResidentPaymentApplicationPreview[] {
    const amount = Number(this.residentPaymentAmount || 0);
    let remaining = amount;
    const agreementAmount = this.payableAgreementAmount;
    const agreementApplied = Math.min(remaining, agreementAmount);
    remaining = Math.max(0, remaining - agreementApplied);

    const moraAmount = Number(this.statement?.summary.currentMora || 0);
    const moraApplied = Math.min(remaining, moraAmount);
    remaining = Math.max(0, remaining - moraApplied);

    const currentApplied = Math.min(remaining, this.currentAliquotPendingAmount);
    return [
      {
        key: 'agreement',
        label: 'Convenio',
        amount: agreementAmount,
        applied: this.roundMoney(agreementApplied),
        detail: this.payableAgreementInstallments.length
          ? `${this.payableAgreementInstallments.length} cuota(s) exigible(s)`
          : 'Sin cuotas exigibles',
      },
      {
        key: 'mora',
        label: 'Mora',
        amount: moraAmount,
        applied: this.roundMoney(moraApplied),
        detail: this.hasOverdueDebt ? `${this.overdueDebtPeriods.length} período(s) vencido(s)` : 'Sin mora vigente',
      },
      {
        key: 'current',
        label: 'Alícuota actual',
        amount: this.currentAliquotPendingAmount,
        applied: this.roundMoney(currentApplied),
        detail: this.currentAliquotPeriod ? `${MONTHS[this.currentAliquotPeriod.month]} ${this.currentAliquotPeriod.year}` : 'Sin alícuota actual pendiente',
      },
    ];
  }

  get filteredHistory(): ResidentHistoryViewRow[] {
    if (!this.statement) return [];
    const from = this.historyDateFrom || '';
    const to = this.historyDateTo || '';
    const periodFilter = this.normalizeText(this.historyPeriod);
    const min = this.historyAmountMin;
    const max = this.historyAmountMax;

    const filtered = this.statement.history.filter(row => {
      const rowDate = this.dateOnly(row.movementDate);
      const amount = Math.abs(Number(row.chargedAmount || row.paidAmount || 0));
      const periodLabel = this.normalizeText(this.historyPeriodLabel(row));
      return (this.movementType === 'ALL' || row.movementType === this.movementType) &&
        (!from || rowDate >= from) &&
        (!to || rowDate <= to) &&
        (!periodFilter || periodLabel.includes(periodFilter)) &&
        (min === null || min === undefined || amount >= min) &&
        (max === null || max === undefined || amount <= max);
    });

    const balances = new Map<ResidentStatementHistoryRow, number>();
    let balance = 0;
    [...filtered]
      .sort((first, second) => this.dateOnly(first.movementDate).localeCompare(this.dateOnly(second.movementDate)) ||
        String(first.createdAt || '').localeCompare(String(second.createdAt || '')))
      .forEach(row => {
        balance += this.historyImpact(row);
        balances.set(row, Math.round(balance * 100) / 100);
      });

    return filtered
      .map(row => ({
        ...row,
        amountImpact: this.historyImpact(row),
        balanceAfter: balances.get(row) || 0,
      }))
      .sort((first, second) => this.compareHistoryRows(first, second));
  }

  get filteredPaymentTransactions(): AliquotPaymentTransaction[] {
    const search = this.normalizeSearchValue(this.paymentsSearch);
    if (!search) return this.paymentTransactions;

    return this.paymentTransactions.filter(transaction => {
      const amount = Number(transaction.amount || 0);
      const rawDate = this.dateOnly(transaction.createdAt);
      const dateParts = rawDate.split('-');
      const longDate = dateParts.length === 3 ? `${dateParts[2]}/${dateParts[1]}/${dateParts[0]}` : rawDate;
      const shortDate = this.formatShortDate(transaction.createdAt);
      const searchable = [
        amount.toFixed(2),
        String(amount),
        rawDate,
        shortDate,
        longDate,
      ].join(' ');
      return this.normalizeSearchValue(searchable).includes(search);
    });
  }

  get selectedPaymentMonthDetails(): PaymentMonthDetail[] {
    if (!this.selectedMoraTransaction) return [];

    const periodDetails: PaymentMonthDetail[] = (this.selectedMoraTransaction.periodApplications || [])
      .filter(item => Number(item.amountForPeriod || 0) > 0.01)
      .map(item => ({
        month: item.month,
        year: item.year,
        amount: Number(item.amountForPeriod || 0),
        pendingAmount: item.pendingAmount,
        application: 'PERIOD' as const,
      }));
    const moraDetails: PaymentMonthDetail[] = (this.selectedMoraTransaction.moraApplications || [])
      .filter(item => Number(item.amount || 0) > 0.01)
      .map(item => ({
        month: item.debtMonth,
        year: item.debtYear,
        amount: Number(item.amount || 0),
        pendingAmount: item.debtCurrentPending,
        application: 'MORA' as const,
      }));
    const agreementDetails: PaymentMonthDetail[] = (this.selectedMoraTransaction.agreementApplications || [])
      .filter(item => Number(item.amount || 0) > 0.01)
      .map(item => ({
        amount: Number(item.amount || 0),
        agreementNumber: item.agreementNumber,
        installmentNo: item.installmentNo,
        pendingAmount: item.pendingAmount,
        agreementPeriodApplications: item.periodApplications || [],
        application: 'AGREEMENT' as const,
      }));
    const initialAgreementDetails: PaymentMonthDetail[] = (this.selectedMoraTransaction.initialAgreementApplications || [])
      .filter(item => Number(item.amount || 0) > 0.01)
      .map(item => ({
        amount: Number(item.amount || 0),
        agreementNumber: item.agreementNumber,
        initialAgreementAllocations: (item.allocations || [])
          .filter(allocation => Number(allocation.amount || 0) > 0.01),
        application: 'AGREEMENT_INITIAL' as const,
      }));
    const balanceDetails: PaymentMonthDetail[] = (this.selectedMoraTransaction.balanceCredits || [])
      .filter(item => Number(item.originalAmount || 0) > 0.01)
      .map(item => ({
        amount: Number(item.originalAmount || 0),
        pendingAmount: Number(item.availableAmount || 0),
        balanceId: item.id,
        application: 'BALANCE' as const,
      }));

    return [...moraDetails, ...periodDetails, ...agreementDetails, ...initialAgreementDetails, ...balanceDetails].sort((first, second) =>
      Number(first.year || 9999) - Number(second.year || 9999) ||
      Number(first.month || 99) - Number(second.month || 99) ||
      first.application.localeCompare(second.application)
    );
  }

  get aliquotReportRows(): AliquotReportRow[] {
    if (!this.statement) return [];
    return this.statement.history
      .filter(row => row.movementType === 'CHARGE')
      .map(row => {
        const chargedAmount = Number(row.chargedAmount || 0);
        const advanceDiscountAmount = Math.min(chargedAmount, Math.max(0, Number(row.advanceDiscountAmount || 0)));
        const discountConfigurationDiscountAmount = Math.min(chargedAmount - advanceDiscountAmount, Math.max(0, Number(row.discountConfigurationDiscountAmount || 0)));
        const netIssuedAmount = Math.max(0, this.roundMoney(chargedAmount - advanceDiscountAmount - discountConfigurationDiscountAmount));
        const paidByAdvance = !!row.paidByAdvance;
        const paidByDiscountConfiguration = !!row.paidByDiscountConfiguration;
        const paidByBalance = !!row.paidByBalance;
        const paidByAgreement = !!row.paidByAgreement;
        const storedPeriodPaidAmount = Math.max(0, Number(row.periodPaidAmount || 0));
        const agreementInitialPaymentAmount = Math.min(netIssuedAmount, Math.max(0, Number(row.agreementInitialPaymentAmount || 0)));
        const agreementPaymentAmount = Math.min(netIssuedAmount, Math.max(0, Number(row.agreementPaymentAmount || agreementInitialPaymentAmount)));
        const paidAmount = paidByAdvance
          ? Number(row.advanceCoveredAmount || netIssuedAmount)
          : paidByDiscountConfiguration
            ? Number(row.discountConfigurationCoveredAmount || 0)
            : paidByAgreement
            ? agreementPaymentAmount
              : Math.max(storedPeriodPaidAmount, this.aliquotPaidAmount(row.paymentId));
        return {
          ...row,
          paidAmount: Math.round(paidAmount * 100) / 100,
          pendingAmount: Math.max(0, this.roundMoney(netIssuedAmount - paidAmount)),
          netIssuedAmount,
          advanceDiscountAmount,
          discountConfigurationDiscountAmount,
          paidByAdvance,
          paidByDiscountConfiguration,
          paidByBalance,
          paidByAgreement,
          agreementInitialPaymentAmount,
          agreementPaymentAmount,
        };
      })
      .sort((first, second) =>
        Number(second.year || 0) - Number(first.year || 0) ||
        Number(second.month || 0) - Number(first.month || 0)
      );
  }

  unitDisplay(value?: string | number | null, short = true, owner?: CondoOwner | null): string {
    return unitDisplay(value, this.config, short, owner?.unitLabelOverride);
  }

  loadOwners() {
    this.loadingOwners = true;
    this.svc.getConfig().subscribe({ next: cfg => this.config = cfg });
    this.svc.getOwners(true).subscribe({
      next: res => {
        this.owners = [...res.owners].sort((first, second) =>
          first.apartmentNumber.localeCompare(second.apartmentNumber, 'es', { numeric: true, sensitivity: 'base' }),
        );
        this.loadingOwners = false;
        if (this.requestedOwnerId) {
          this.selectedOwnerId = this.requestedOwnerId;
          this.loadStatement();
        }
      },
      error: () => this.loadingOwners = false,
    });
  }

  onOwnerSelectionChange() {
    this.loadStatement();
  }

  releaseOwnerSelectorFocus() {
    // Dropdown.hide(true) vuelve a enfocar su elemento interno en un timer. El
    // evento onHide ocurre después de esa secuencia y permite liberarlo sin
    // desenfocar controles que el usuario haya pulsado posteriormente.
    window.setTimeout(() => {
      const focusedElement = document.activeElement;
      if (focusedElement instanceof HTMLElement && focusedElement.closest('.owner-select')) {
        focusedElement.blur();
      }
    });
  }

  loadStatement() {
    if (!this.selectedOwnerId) {
      this.statement = null;
      this.paymentTransactions = [];
      this.ownerAgreements = [];
      this.paymentsSearch = '';
      return;
    }
    this.loadingStatement = true;
    this.statement = null;
    this.paymentTransactions = [];
    this.ownerAgreements = [];
    this.paymentsSearch = '';
    forkJoin({
      statement: this.svc.getResidentStatement(this.selectedOwnerId),
      transactions: this.svc.getPaymentTransactions({ ownerId: this.selectedOwnerId }),
      agreements: this.canViewAgreements ? this.svc.getAgreements({ ownerId: this.selectedOwnerId }) : of([]),
    }).subscribe({
      next: ({ statement, transactions, agreements }) => {
        this.statement = statement;
        this.paymentTransactions = transactions.rows;
        this.ownerAgreements = agreements;
        this.loadAgreementDetails(agreements);
        this.loadingStatement = false;
        this.openPaymentFromResidentNavigation();
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se cargó la ficha', detail: err.error?.message || 'Intenta nuevamente' });
        this.paymentTransactions = [];
        this.ownerAgreements = [];
        this.loadingStatement = false;
        this.clearPaymentNavigationRequest();
      },
    });
  }

  loadAgreementDetails(agreements: PaymentAgreement[]) {
    if (!agreements.length || !this.canViewAgreements) {
      this.loadingAgreements = false;
      return;
    }
    this.loadingAgreements = true;
    forkJoin(agreements.map(agreement => this.svc.getAgreement(agreement.id))).subscribe({
      next: details => { this.ownerAgreements = details; this.loadingAgreements = false; },
      error: () => this.loadingAgreements = false,
    });
  }

  canApplyBalanceToAgreement(agreement: PaymentAgreement): boolean {
    return this.canManageAgreements && agreement.status === 'ACTIVE' && Number(agreement.pendingAmount || 0) > 0.01;
  }

  openAgreementBalanceDialog(agreement: PaymentAgreement) {
    if (!this.canApplyBalanceToAgreement(agreement) || !this.selectedOwnerId) return;
    this.agreementForBalance = agreement;
    this.agreementAvailableBalance = 0;
    this.agreementBalanceAmount = null;
    this.showAgreementBalanceDialog = true;
    this.svc.getAgreementOwnerContext(this.selectedOwnerId).subscribe({
      next: context => {
        this.agreementAvailableBalance = Number(context.availableBalance || 0);
        this.agreementBalanceAmount = this.agreementBalanceMaximum || null;
      },
      error: err => {
        this.showAgreementBalanceDialog = false;
        this.msg.add({ severity: 'error', summary: 'No se consultó el saldo', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  applyBalanceToAgreement() {
    if (!this.agreementForBalance || this.applyingAgreementBalance || !this.agreementBalanceAmount) return;
    const amount = Number(this.agreementBalanceAmount);
    if (amount <= 0 || amount > this.agreementBalanceMaximum + 0.01) {
      this.msg.add({ severity: 'warn', summary: 'Monto no disponible', detail: 'Indica un valor dentro del saldo a favor disponible y del pendiente del convenio.' });
      return;
    }
    this.applyingAgreementBalance = true;
    this.svc.applyAgreementBalance(this.agreementForBalance.id, amount).subscribe({
      next: result => {
        this.applyingAgreementBalance = false;
        this.showAgreementBalanceDialog = false;
        this.msg.add({ severity: 'success', summary: 'Saldo aplicado', detail: `${result.balanceUsed.toFixed(2)} aplicado al convenio por orden de cuotas.` });
        this.loadStatement();
      },
      error: err => {
        this.applyingAgreementBalance = false;
        this.msg.add({ severity: 'error', summary: 'No se aplicó el saldo', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  hasAgreementInstallmentPeriodApplications(installment: PaymentAgreementInstallment): boolean {
    return (installment.periodApplications || []).length > 0;
  }

  openAgreementInstallmentDetail(agreement: PaymentAgreement, installment: PaymentAgreementInstallment) {
    if (!this.hasAgreementInstallmentPeriodApplications(installment)) return;
    this.selectedAgreementNumber = agreement.agreementNumber;
    this.selectedAgreementInstallment = installment;
    this.showAgreementInstallmentDetailDialog = true;
  }

  agreementInstallmentPeriodStatusSeverity(status: 'PAID' | 'PARTIAL' | 'PENDING'): TagSeverity {
    return status === 'PAID' ? 'success' : status === 'PARTIAL' ? 'warning' : 'secondary';
  }

  clearFilters() {
    this.historyDateFrom = '';
    this.historyDateTo = '';
    this.historyPeriod = '';
    this.historyAmountMin = null;
    this.historyAmountMax = null;
    this.movementType = 'ALL';
    this.sortBy = 'date';
    this.sortDir = 'desc';
  }

  openMoraPeriods(transaction: AliquotPaymentTransaction) {
    this.loadingPaymentDetails = true;
    this.selectedMoraTransaction = transaction;
    this.showMoraDialog = true;
    this.svc.getPaymentTransaction(transaction.id).subscribe({
      next: detail => {
        this.selectedMoraTransaction = detail;
        this.loadingPaymentDetails = false;
      },
      error: err => {
        this.loadingPaymentDetails = false;
        this.showMoraDialog = false;
        this.msg.add({ severity: 'error', summary: 'No se cargó el detalle', detail: err.error?.message || 'Intenta nuevamente' });
      },
    });
  }

  openAgreementApplications(transaction: AliquotPaymentTransaction) {
    this.selectedAgreementTransaction = transaction;
    this.showAgreementDialog = true;
  }

  downloadCertificate() {
    if (!this.selectedOwnerId) return;
    this.downloadingCertificate = true;
    this.svc.downloadDebtCertificate(this.selectedOwnerId).subscribe({
      next: blob => {
        this.downloadBlob(blob, `certificado-de-deuda-${this.statement?.owner.apartmentNumber || 'propietario'}.pdf`);
        this.downloadingCertificate = false;
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el certificado', detail: err.error?.message || 'Intenta nuevamente' });
        this.downloadingCertificate = false;
      },
    });
  }

  downloadPaymentRecord(record: AliquotPaymentRecord) {
    this.downloadingRecordId = record.id;
    this.svc.downloadPaymentRecordPdf(record.id).subscribe({
      next: blob => {
        this.downloadBlob(blob, `comprobante-pago-${record.paymentDate}.pdf`);
        this.downloadingRecordId = '';
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el comprobante', detail: err.error?.message || 'Intenta nuevamente' });
        this.downloadingRecordId = '';
      },
    });
  }

  downloadTransactionReceipt(transaction: AliquotPaymentTransaction) {
    this.downloadingTransactionReceiptId = transaction.id;
    this.svc.downloadPaymentTransactionPdf(transaction.id).subscribe({
      next: blob => {
        this.downloadBlob(blob, `comprobante-pago-${this.formatShortDate(transaction.paymentDate) || transaction.id}.pdf`);
        this.downloadingTransactionReceiptId = '';
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el comprobante', detail: err.error?.message || 'Intenta nuevamente' });
        this.downloadingTransactionReceiptId = '';
      },
    });
  }

  downloadNewPaymentReceipt() {
    if (!this.registeredPaymentTransactionId) return;
    this.downloadingNewPaymentReceipt = true;
    this.svc.downloadPaymentTransactionPdf(this.registeredPaymentTransactionId).subscribe({
      next: blob => {
        this.downloadBlob(blob, `comprobante-pago-${this.registeredPaymentTransactionId}.pdf`);
        this.showPaymentSuccessDialog = false;
        this.downloadingNewPaymentReceipt = false;
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el comprobante', detail: err.error?.message || 'Intenta nuevamente' });
        this.downloadingNewPaymentReceipt = false;
      },
    });
  }

  sendPaymentRecord(record: AliquotPaymentRecord) {
    if (!this.canSendPaymentRecordEmail) return;
    this.emailingRecordId = record.id;
    this.svc.sendPaymentRecordEmail(record.id).subscribe({
      next: res => {
        this.msg.add({ severity: 'success', summary: 'Comprobante enviado', detail: res.ownerEmail });
        this.emailingRecordId = '';
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se envió el comprobante', detail: err.error?.message || 'Verifica el correo del propietario' });
        this.emailingRecordId = '';
      },
    });
  }

  openOriginalProof(record: AliquotPaymentRecord) {
    if (!record.proofUrl) return;
    this.openProofModal(record.proofUrl, `Comprobante ${this.paymentPeriodLabel(record)}`);
  }

  paymentPeriodLabel(record: AliquotPaymentRecord): string {
    return record.month && record.year ? `${MONTHS[record.month]} ${record.year}` : '—';
  }

  historyPeriodLabel(row: ResidentStatementHistoryRow): string {
    return row.month && row.year ? `${MONTHS[row.month]} ${row.year}` : '—';
  }

  isLegacyRecord(value: { isLegacy?: boolean; isHistorical?: boolean; dataOrigin?: string } | null | undefined): boolean {
    return !!value?.isHistorical || !!value?.isLegacy || value?.dataOrigin === 'LEGACY';
  }

  legacyNotice(value?: { legacyNotice?: string | null; isHistorical?: boolean } | null): string {
    if (value?.isHistorical && !value?.legacyNotice) return 'Período regularizado mediante un pago anual con descuento.';
    return value?.legacyNotice || 'Información histórica heredada; validar soporte en el sistema anterior.';
  }

  transactionSourceLabel(transaction: AliquotPaymentTransaction): string {
    if (transaction.isHistoricalAgreement) return 'Convenio registrado como histórico';
    const labels: Record<AliquotPaymentTransaction['sourceType'], string> = {
      MANUAL: 'Manual',
      OCR: 'OCR',
      PROOF: 'Portal',
      BANK_MOVEMENT: 'Movimiento bancario',
      OWNER_REQUEST: 'Solicitud aprobada',
      DIRECT_MORA: 'Abono directo a mora',
      IMPORT: 'Importación',
      ADVANCE_PAYMENT: 'Pago adelantado',
      AGREEMENT_INITIAL: 'Abono inicial de convenio',
    };
    return labels[transaction.sourceType] || transaction.sourceType;
  }

  transactionPeriodLabel(transaction: AliquotPaymentTransaction): string {
    const applications = transaction.periodApplications || [];
    const periodApplications = applications.filter(item => Number(item.amountForPeriod || 0) > 0);
    if (!periodApplications.length && transaction.amountForMora > 0) return 'Varios meses';
    if (!periodApplications.length) return '—';
    if (periodApplications.length === 1) {
      const app = periodApplications[0];
      return app.month && app.year ? `${MONTHS[app.month]} ${app.year}` : 'Período';
    }
    return `${periodApplications.length} períodos`;
  }

  hasTransactionMonthDetails(transaction: AliquotPaymentTransaction): boolean {
    // El detalle cobra sentido cuando parte del pago se distribuyó a mora;
    // incluye tanto abonos parciales como pagos mixtos de mora y período.
    return !!transaction.hasDetails;
  }

  balanceApplicationsFor(detail: PaymentMonthDetail) {
    if (!detail.balanceId || !this.selectedMoraTransaction) return [];
    return (this.selectedMoraTransaction.balanceApplications || [])
      .filter(application => application.balanceId === detail.balanceId);
  }

  openBalanceApplications(detail: PaymentMonthDetail) {
    const applications = this.balanceApplicationsFor(detail);
    if (!applications.length) return;
    this.selectedBalanceApplications = applications;
    this.showBalanceApplicationsDialog = true;
  }

  openBalanceSourceTransaction(sourceTransactionId: string) {
    const sourceTransaction = this.paymentTransactions.find(transaction => transaction.id === sourceTransactionId);
    if (sourceTransaction) {
      this.openMoraPeriods(sourceTransaction);
      return;
    }
    this.loadingPaymentDetails = true;
    this.selectedMoraTransaction = null;
    this.showMoraDialog = true;
    this.svc.getPaymentTransaction(sourceTransactionId).subscribe({
      next: detail => {
        this.selectedMoraTransaction = detail;
        this.loadingPaymentDetails = false;
      },
      error: err => {
        this.loadingPaymentDetails = false;
        this.showMoraDialog = false;
        this.msg.add({ severity: 'error', summary: 'No se cargó el saldo a favor', detail: err.error?.message || 'Intenta nuevamente' });
      },
    });
  }

  openInitialAgreementApplications(detail: PaymentMonthDetail) {
    const allocations = detail.initialAgreementAllocations || [];
    if (!allocations.length) return;
    this.selectedInitialAgreementAllocations = allocations;
    this.showInitialAgreementApplicationsDialog = true;
  }

  openAgreementPeriodApplications(detail: PaymentMonthDetail) {
    const applications = detail.agreementPeriodApplications || [];
    if (!applications.length) return;
    this.selectedAgreementPeriodApplications = applications;
    this.showAgreementPeriodApplicationsDialog = true;
  }

  agreementPeriodApplicationStatus(application: PaymentTransactionAgreementPeriodApplication): string {
    if (application.status === 'PARTIAL') return 'Parcial';
    if (application.status === 'PAID') return 'Pagado';
    return 'Aplicado';
  }

  initialAgreementAllocationStatus(allocation: InitialAgreementAllocation): string {
    const total = Number(allocation.totalAmount || 0);
    return total > 0 && Number(allocation.amount || 0) >= total - 0.01 ? 'Total' : 'Parcial';
  }

  balanceDiscountConfigurationsFor(detail: PaymentMonthDetail) {
    if (!detail.balanceId || !this.selectedMoraTransaction) return [];
    return (this.selectedMoraTransaction.balanceDiscountConfigurationReservations || [])
      .filter(reservation => reservation.balanceId === detail.balanceId);
  }

  openBalanceDiscountConfigurations(detail: PaymentMonthDetail) {
    const reservations = this.balanceDiscountConfigurationsFor(detail);
    if (!reservations.length) return;
    this.selectedBalanceDiscountConfigurations = reservations;
    this.showBalanceDiscountConfigurationsDialog = true;
  }

  openDiscountDetail(configurationId?: string | null) {
    if (!configurationId) return;
    this.selectedDiscountDetail = null;
    this.loadingDiscountDetail = true;
    this.showDiscountDetailDialog = true;
    this.svc.getDiscountConfiguration(configurationId).subscribe({
      next: detail => {
        this.selectedDiscountDetail = detail;
        this.loadingDiscountDetail = false;
      },
      error: err => {
        this.loadingDiscountDetail = false;
        this.showDiscountDetailDialog = false;
        this.msg.add({ severity: 'error', summary: 'No se cargó el descuento', detail: err.error?.message || 'Intenta nuevamente' });
      },
    });
  }

  balanceApplicationPeriodLabel(application: { month?: number | null; year?: number | null }): string {
    return application.month && application.year ? `${MONTHS[application.month]} ${application.year}` : 'Período';
  }

  aliquotReportStatusLabel(row: AliquotReportRow): string {
    if (this.isAliquotReportAgreement(row)) return 'Convenio';
    if (row.status === 'OVERDUE') return 'Mora';
    return this.statusLabel(row.status);
  }

  aliquotReportStatusSeverity(row: AliquotReportRow): TagSeverity {
    if (this.isAliquotReportAgreement(row)) return 'info';
    if (row.status === 'OVERDUE') return 'danger';
    return this.statusSeverity(row.status);
  }

  isAliquotReportAgreement(row: AliquotReportRow): boolean {
    return !!row.paidByAgreement && (row.pendingAmount > 0.01 || row.paidAmount <= 0.01);
  }

  paymentMonthDetailLabel(detail: PaymentMonthDetail): string {
    if (detail.application === 'AGREEMENT') {
      return `Convenio ${detail.agreementNumber || '—'} - cuota ${detail.installmentNo || '—'}`;
    }
    if (detail.application === 'AGREEMENT_INITIAL') {
      const agreement = detail.agreementNumber || '—';
      return detail.month && detail.year
        ? `Abono inicial · ${MONTHS[detail.month]} ${detail.year} · convenio ${agreement}`
        : `Abono inicial del convenio ${agreement}`;
    }
    if (detail.application === 'BALANCE') return 'Saldo a favor';
    return detail.month && detail.year ? `${MONTHS[detail.month]} ${detail.year}` : 'Mora sin período asociado';
  }

  agreementStatusLabel(status?: string | null): string {
    if (status === 'ACTIVE') return 'Activo';
    if (status === 'COMPLETED') return 'Completado';
    if (status === 'CANCELLED') return 'Cancelado';
    return '—';
  }

  agreementStatusSeverity(status?: string | null): TagSeverity {
    if (status === 'COMPLETED') return 'success';
    if (status === 'CANCELLED') return 'danger';
    return 'info';
  }

  agreementPeriodLabel(period: { month: number; year: number; periodConcept?: string }): string {
    return period.periodConcept || `${MONTHS[period.month]} ${period.year}`;
  }

  agreementInstallmentLabel(status?: string | null): string {
    return this.statusLabel(status);
  }

  agreementInstallmentSeverity(status?: string | null): TagSeverity {
    return this.statusSeverity(status);
  }

  openTransactionProof(transaction: AliquotPaymentTransaction) {
    if (!transaction.proofUrl) return;
    this.openProofModal(transaction.proofUrl, `Comprobante ${this.formatShortDate(transaction.paymentDate)}`);
  }

  openResidentPaymentDialog() {
    if (!this.statement || !this.canShowResidentPaymentAction) return;
    this.residentPaymentTarget = this.automaticResidentPaymentTarget();
    this.residentPaymentAmount = this.defaultResidentPaymentAmount(this.residentPaymentTarget);
    this.residentPaymentReference = '';
    this.residentPaymentDate = this.todayIso();
    this.residentPaymentNotes = '';
    this.residentPaymentFile = null;
    this.residentBillingData = undefined;
    this.residentBillingValid = true;
    this.showResidentPaymentDialog = true;
  }

  private openPaymentFromResidentNavigation() {
    if (!this.openPaymentFromNavigation) return;
    this.openPaymentFromNavigation = false;
    this.clearPaymentNavigationRequest();
    if (this.canShowResidentPaymentAction) this.openResidentPaymentDialog();
    else this.msg.add({ severity: 'warn', summary: 'Sin permiso', detail: 'No tienes permiso para registrar pagos de residentes.' });
  }

  private clearPaymentNavigationRequest() {
    if (this.route.snapshot.queryParamMap.get('registerPayment') !== 'true') return;
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { registerPayment: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  onResidentPaymentFileSelect(event: Event) {
    const input = event.target as HTMLInputElement;
    this.residentPaymentFile = input.files?.[0] || null;
    input.value = '';
  }

  clearResidentPaymentFile() {
    this.residentPaymentFile = null;
  }

  registerResidentPayment() {
    if (!this.statement || !this.residentPaymentValid) return;
    this.savingResidentPayment = true;
    const notes = this.residentPaymentNotes?.trim() || undefined;
    const amount = Number(this.residentPaymentAmount || 0);
    const sourceReference = this.residentPaymentReference.trim();

    const request = this.svc.registerOwnerPayment(this.statement.owner.id, {
      amount,
      paymentDate: this.residentPaymentDate,
      sourceReference,
      notes,
      file: this.residentPaymentFile,
      billingData: this.residentBillingData,
    });

    request.subscribe({
      next: result => {
        this.msg.add({ severity: 'success', summary: 'Pago registrado', detail: this.selectedPaymentTargetLabel });
        this.savingResidentPayment = false;
        this.showResidentPaymentDialog = false;
        this.residentPaymentFile = null;
        this.registeredPaymentTransactionId = result?.paymentTransactionId || '';
        this.showPaymentSuccessDialog = true;
        this.loadStatement();
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se registró el pago', detail: err.error?.message || 'Intenta nuevamente' });
        this.savingResidentPayment = false;
      },
    });
  }

  onResidentBillingDataChange(data: BillingDataPayload) {
    this.residentBillingData = data;
  }

  openSelectedProofInNewTab() {
    if (!this.selectedProofUrl) return;
    window.open(this.selectedProofUrl, '_blank', 'noopener');
  }

  closeProofDialog() {
    this.showProofDialog = false;
    this.selectedProofUrl = '';
    this.selectedProofSafeUrl = null;
  }

  private openProofModal(url: string, title: string) {
    this.selectedProofUrl = url;
    this.selectedProofSafeUrl = this.sanitizer.bypassSecurityTrustResourceUrl(url);
    this.selectedProofTitle = title;
    this.showProofDialog = true;
  }

  private formatShortDate(value?: string | null): string {
    if (!value) return '';
    const [year, month, day] = String(value).slice(0, 10).split('-');
    return day && month && year ? `${day}/${month}/${year.slice(2)}` : String(value);
  }

  historyLabel(row: ResidentStatementHistoryRow): string {
    if (row.movementType === 'CHARGE') return 'Alícuota emitida';
    if (row.movementType === 'MORA') return 'Abono directo a mora';
    if (row.amountForMora > 0 && row.amountForPeriod > 0) return 'Pago mixto';
    if (row.amountForMora > 0) return 'Pago a mora';
    return 'Pago al período';
  }

  historySeverity(row: ResidentStatementHistoryRow): TagSeverity {
    if (row.movementType === 'CHARGE') return 'secondary';
    if (row.movementType === 'PAYMENT' || row.movementType === 'MORA') return 'success';
    return 'info';
  }

  historyIcon(row: ResidentStatementHistoryRow): string {
    if (row.movementType === 'CHARGE') return 'pi pi-arrow-up-right';
    if (row.movementType === 'MORA') return 'pi pi-history';
    return 'pi pi-arrow-down-left';
  }

  statusSeverity(status?: string | null): TagSeverity {
    if (status === 'PAID') return 'success';
    if (status === 'PARTIAL') return 'warning';
    if (status === 'OVERDUE') return 'danger';
    if (status === 'PENDING') return 'info';
    return 'secondary';
  }

  statusLabel(status?: string | null): string {
    if (status === 'PAID') return 'Pagado';
    if (status === 'PARTIAL') return 'Parcial';
    if (status === 'OVERDUE') return 'Vencido';
    if (status === 'PENDING') return 'Pendiente';
    return '—';
  }

  statusHint(row: ResidentStatementHistoryRow): string {
    if (row.status === 'OVERDUE') return 'Cartera vencida';
    if (row.status === 'PAID') return 'Cancelado';
    if (row.status === 'PARTIAL') return 'Abono parcial';
    if (row.status === 'PENDING') return 'Por cobrar';
    if (row.movementType === 'MORA') return 'Aplicado a mora';
    return 'Movimiento registrado';
  }

  private compareHistoryRows(first: ResidentHistoryViewRow, second: ResidentHistoryViewRow): number {
    const factor = this.sortDir === 'asc' ? 1 : -1;
    const a = this.historySortValue(first);
    const b = this.historySortValue(second);
    if (typeof a === 'number' && typeof b === 'number') return (a - b) * factor;
    return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' }) * factor;
  }

  private historySortValue(row: ResidentHistoryViewRow): string | number {
    if (this.sortBy === 'amount') return Math.abs(row.amountImpact);
    if (this.sortBy === 'period') return Number(row.year || 0) * 100 + Number(row.month || 0);
    if (this.sortBy === 'type') return `${row.movementType}-${row.status || ''}`;
    return `${this.dateOnly(row.movementDate)}-${row.createdAt || ''}`;
  }

  private historyImpact(row: ResidentStatementHistoryRow): number {
    return Number(row.chargedAmount || 0) - Number(row.paidAmount || 0);
  }

  private aliquotPaidAmount(paymentId?: string | null): number {
    if (!paymentId) return 0;

    const transactionRecordIds = new Set(
      this.paymentTransactions.flatMap(transaction =>
        (transaction.periodApplications || [])
          .map(application => application.paymentRecordId || application.id)
          .filter((id): id is string => !!id)
      )
    );
    const transactionAmount = this.paymentTransactions.reduce((sum, transaction) => {
      const amountForPeriod = (transaction.periodApplications || [])
        .filter(application => application.paymentId === paymentId)
        .reduce((total, application) => total + Number(application.amountForPeriod || 0), 0);
      const amountForMora = (transaction.moraApplications || [])
        .filter(application => application.debtPaymentId === paymentId)
        .reduce((total, application) => total + Number(application.amount || 0), 0);
      return sum + amountForPeriod + amountForMora;
    }, 0);

    const legacyHistoryAmount = this.statement?.history
      .filter(payment => payment.movementType === 'PAYMENT' && payment.paymentId === paymentId)
      .filter(payment => !payment.recordId || !transactionRecordIds.has(payment.recordId))
      .reduce((sum, payment) => sum + Number(payment.amountForPeriod || 0), 0) || 0;

    return transactionAmount + legacyHistoryAmount;
  }

  private defaultResidentPaymentAmount(target: ResidentPaymentTarget): number | null {
    if (!target) return null;
    if (target === 'MORA') return Number(this.statement?.summary.currentMora || 0) || null;
    const period = (this.statement?.debtPeriods || []).find(item => item.paymentId === target);
    return period ? this.residentPaymentMaxAmount : null;
  }

  private automaticResidentPaymentTarget(): ResidentPaymentTarget {
    const periods = this.statement?.debtPeriods || [];
    const currentPeriod = periods
      .filter(period => period.status !== 'OVERDUE')
      .sort((a, b) => (b.year - a.year) || (b.month - a.month))[0];
    if (currentPeriod && this.canRegisterResidentPeriodPayment) return currentPeriod.paymentId;

    // Sin período vigente, un período vencido permite que el backend aplique el
    // pago íntegramente a la mora acumulada.
    const overduePeriod = periods.find(period => period.status === 'OVERDUE');
    if (overduePeriod && this.canRegisterResidentPeriodPayment) return overduePeriod.paymentId;

    if (Number(this.statement?.summary.currentMora || 0) > 0 && this.canRegisterResidentMoraPayment) {
      return 'MORA';
    }
    return '';
  }

  private roundMoney(value: number): number {
    return Math.round(Number(value || 0) * 100) / 100;
  }

  private todayIso(): string {
    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private firstDayOfNextMonth(): string {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  }

  private dateOnly(value?: string | null): string {
    return value ? String(value).slice(0, 10) : '';
  }

  private shortOwnerName(fullName?: string | null): string {
    const nameParts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    return nameParts.slice(0, 2).join(' ') || 'Sin nombre';
  }

  private ownerSearchKey(owner: CondoOwner): string {
    const unit = String(owner.apartmentNumber || '');
    const display = this.unitDisplay(owner.apartmentNumber, true, owner);
    return [
      owner.fullName,
      unit,
      display,
      this.normalizeSearchValue(unit),
      this.normalizeSearchValue(display),
      this.unitCompactAliases(unit),
      this.unitCompactAliases(display),
      this.normalizeText(`${unit} ${owner.fullName}`),
    ].join(' ');
  }

  private unitCompactAliases(value?: string | number | null): string {
    const normalized = this.normalizeText(value).replace(/[^a-z0-9]+/g, ' ').trim();
    const tokens = normalized.split(' ').filter(Boolean);
    const aliases = new Set<string>();
    for (let index = 0; index < tokens.length - 1; index++) {
      if (/^[a-z]+$/.test(tokens[index]) && /^\d+$/.test(tokens[index + 1])) {
        aliases.add(`${tokens[index].slice(-1)}${tokens[index + 1]}`);
      }
    }
    const compact = this.normalizeSearchValue(value);
    if (/^[a-z]+\d+$/.test(compact)) aliases.add(compact.replace(/^[a-z]+([a-z]\d+)$/, '$1'));
    return [...aliases].join(' ');
  }

  private normalizeSearchValue(value?: string | number | null): string {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '');
  }

  private normalizeText(value?: string | number | null): string {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  private downloadBlob(blob: Blob, filename: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }
}
