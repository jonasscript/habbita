// ── Auth ────────────────────────────────────────────────────
export interface LoginRequest { email: string; password: string; }
export interface AuthRole {
  id: string;
  code: string;
  name: string;
  description?: string | null;
  isSystem?: boolean;
}
export interface AppMenuOption {
  id: string;
  name: string;
  label: string;
  path?: string | null;
  icon?: string | null;
  parent_id?: string | null;
  sort_order: number;
  is_active: boolean;
  is_navigation: boolean;
  children?: AppMenuOption[];
}
export interface AuthUser {
  id: string;
  email: string;
  role: AuthRole;
  roleId: string;
  roleCode: string;
  roleName: string;
  isSystemAdmin: boolean;
  permissions: string[];
  menu?: AppMenuOption[];
}
export interface AuthResponse {
  token: string;
  user: AuthUser;
}
export type UserRole = string;

// ── Shared ──────────────────────────────────────────────────
export interface ApiResponse<T> { success: boolean; message: string; data: T; }
export interface PaginatedResponse<T> {
  employees: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

// ── Employees ───────────────────────────────────────────────
export type ContractType = 'INDEFINIDO' | 'PLAZO_FIJO' | 'OBRA_CIERTA';
export type EmployeeStatus = 'ACTIVE' | 'VACATION' | 'INACTIVE';

export interface Department { id: string; name: string; _count?: { employees: number }; }
export interface Employee {
  id: string; firstName: string; lastName: string;
  cedula: string; phone?: string; address?: string;
  birthDate?: string; hireDate: string;
  contractType: ContractType; position: string;
  baseSalary: number; status: EmployeeStatus;
  departmentId: string; department: Department;
  user: { email: string; role: UserRole };
}

// ── Payroll ─────────────────────────────────────────────────
export type PeriodStatus = 'DRAFT' | 'APPROVED' | 'CLOSED';
export interface PayrollPeriod {
  id: string; month: number; year: number; status: PeriodStatus;
  createdAt: string; closedAt?: string;
  details?: PayrollDetail[];
  _count?: { details: number };
}
export interface PayrollDetail {
  id: string; periodId: string; employeeId: string;
  employee: Employee;
  baseSalary: number; extraHoursSupp: number; extraHoursExtr: number;
  extraHoursSuppAmount: number; extraHoursExtrAmount: number; otherBonuses: number;
  grossSalary: number; iessEmployee: number; loanDiscount: number;
  otherDiscounts: number; netSalary: number; iessEmployer: number;
  decimoTerceroAccum: number; decimoCuartoAccum: number;
  fondosReserva: number; vacacionesProvision: number; notes?: string;
}

// ── Vacations ───────────────────────────────────────────────
export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export interface VacationBalance {
  id: string; employeeId: string; totalEarned: number; totalUsed: number; available: number;
  employee?: { firstName: string; lastName: string; hireDate: string };
}
export interface VacationRequest {
  id: string; employeeId: string; startDate: string; endDate: string;
  days: number; reason?: string; status: RequestStatus;
  reviewedBy?: string; reviewNotes?: string; createdAt: string;
  employee?: { firstName: string; lastName: string; department?: Department };
}

// ── Shifts ──────────────────────────────────────────────────
export interface ShiftTemplate { id: string; name: string; startTime: string; endTime: string; isNight: boolean; color: string; }
export interface ShiftAssignment {
  id: string; employeeId: string; shiftId: string; date: string; post?: string; notes?: string;
  employee?: { firstName: string; lastName: string; cedula: string };
  shift?: ShiftTemplate;
}

// ── Announcements ────────────────────────────────────────────
export type AnnouncementType = 'INFO' | 'URGENT' | 'REMINDER';
export type AnnouncementStatus = 'DRAFT' | 'SCHEDULED' | 'SENT';
export interface Announcement {
  id: string; title: string; body: string; type: AnnouncementType;
  scheduledAt?: string; sentAt?: string; status: AnnouncementStatus;
  createdBy: string; createdAt: string; _count?: { recipients: number };
}

// ── Condominium ──────────────────────────────────────────────
export type CondoBillingMode = 'EXPENSE_PERCENTAGE' | 'FIXED_FEE';
export type CondoFixedFeeSource = 'DEFAULT' | 'OWNER_OVERRIDE' | 'PERIOD_OVERRIDE';
export type CondoPeriodType = 'REGULAR' | 'EXTRAORDINARY';
export type CondoDataOrigin = 'LEGACY' | 'NUBBIK';

export interface CondoConfig {
  id: string;
  name: string;
  legal_name?: string | null;
  logo_url?: string | null;
  logo_public_id?: string | null;
  admin_email?: string;
  operation_start_date?: string | null;
  module_label: string;
  unit_label: string;
  unit_label_short: string;
  unit_placeholder: string;
  fixed_maintenance: number;
  fixed_security: number;
  fixed_cleaning: number;
  fixed_other: number;
  billing_mode: CondoBillingMode;
  default_fixed_fee: number;
  mora_enabled: boolean;
  mora_rate: number;
  mora_grace_days: number;
  capital_reserve_pct:  number;
  capital_reserve_type: 'PERCENTAGE' | 'FIXED';
  bad_debt_pct:         number;
  bad_debt_type:        'PERCENTAGE' | 'FIXED';
  created_at?: string;
  updated_at?: string;
}
export interface CondoOwner {
  id: string; fullName: string; apartmentNumber: string; documentNumber?: string | null; email?: string | null; phone?: string | null;
  unitLabelOverride?: string | null;
  participationPct: number; fixedFeeOverride?: number | null; fixedFeeNotes?: string | null;
  moraAmount: number; debtPeriodsTotal?: number; unassignedMoraAmount?: number;
  userId?: string | null; portalEmail?: string | null; portalEnabled?: boolean; isActive: boolean; createdAt: string;
  overduePeriods?: number;
  debtPeriodsCount?: number;
  debtPeriods?: CondoMoraPeriod[];
  moraPayments?: MoraPaymentRecord[];
}

export type BillingIdentificationType = 'CEDULA' | 'RUC' | 'PASSPORT';
export type BillingProfileMode = 'OWNER' | 'OTHER';

export interface BillingProfile {
  id?: string | null;
  ownerId: string;
  mode: BillingProfileMode;
  identificationType?: BillingIdentificationType | null;
  identificationNumber?: string | null;
  legalName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  persisted?: boolean;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export type BillingDataPayload = Omit<BillingProfile, 'id' | 'ownerId' | 'persisted' | 'createdAt' | 'updatedAt'>;

export interface CondoPeriodFixedFee {
  id: string;
  periodId: string;
  ownerId: string;
  amount: number;
  source: CondoFixedFeeSource;
  notes?: string | null;
  createdAt?: string;
  updatedAt?: string;
  owner?: CondoOwner;
}

export interface CondoMoraPeriod {
  periodId: string;
  paymentId: string;
  month: number;
  year: number;
  status?: PaymentStatus | null;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
  closedAt?: string;
  totalDue?: number;
  aliquotAmount: number;
  extrasTotal: number;
  amountPaid: number;
  pendingAmount: number;
}

export interface MoraPaymentRecord {
  id: string;
  ownerId?: string;
  debtPaymentId?: string;
  debtMonth?: number;
  debtYear?: number;
  debtTotalAmount?: number;
  debtCurrentPending?: number;
  amount: number;
  paymentDate: string;
  paymentType: 'ALIQUOT_EXCESS' | 'DIRECT';
  proofUrl?: string;
  notes?: string;
  createdAt: string;
}

export type CondoOwnerPaymentHistoryMovementType =
  'ALIQUOT_CHARGE' | 'PAYMENT' | 'DIRECT_MORA_PAYMENT' | 'OVERDUE_BALANCE';

export interface CondoOwnerPaymentHistoryRow {
  movementType: CondoOwnerPaymentHistoryMovementType;
  ownerId: string;
  apartmentNumber: string;
  ownerName: string;
  movementDate: string;
  month?: number | null;
  year?: number | null;
  paymentId?: string | null;
  recordId?: string | null;
  status?: PaymentStatus | null;
  chargedAmount: number;
  paidAmount: number;
  pendingAmount: number;
  amountForPeriod: number;
  amountForMora: number;
  moraPaymentAmount: number;
  notes?: string | null;
  proofUrl?: string | null;
}

export interface CondoOwnerPaymentHistoryReport {
  rows: CondoOwnerPaymentHistoryRow[];
  summary: {
    totalCharged: number;
    totalPaid: number;
    totalPending: number;
    totalAppliedToMora: number;
    currentMora: number;
  };
}
export interface CondoExpensePeriod {
  id: string; month: number; year: number;
  period_type?: CondoPeriodType;
  periodType?: CondoPeriodType;
  period_concept?: string;
  periodConcept?: string;
  fixed_maintenance: number; fixed_security: number; fixed_cleaning: number; fixed_other: number;
  variable_expenses: number; variable_notes?: string;
  total_expenses: number;
  capital_reserve: number;
  bad_debt_provision: number;
  total_provisions: number;
  grand_total: number;
  billing_mode: CondoBillingMode;
  default_fixed_fee: number;
  fixed_fee_total?: number;
  data_origin?: CondoDataOrigin;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
  status: PeriodStatus; notes?: string;
  generated_at?: string; closed_at?: string;
  created_at: string; updated_at: string;
  total_payments?: number; paid_count?: number; total_collected?: number;
  payments?: AliquotPayment[];
  provisions?: CondoPeriodProvision[];
  fixedFees?: CondoPeriodFixedFee[];
}

export interface CondoPeriodProvision {
  id: string;
  provisionId?: string;
  name: string;
  amount: number;
  description?: string;
  createdAt?: string;
}

export type PaymentStatus = 'PENDING' | 'PARTIAL' | 'PAID' | 'OVERDUE';
export type AgreementStatus = 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
export type AgreementInstallmentStatus = PaymentStatus;

export interface PaymentAgreementEligiblePeriod {
  paymentId: string; month: number; year: number; periodType?: CondoPeriodType;
  periodConcept?: string; totalDue: number; paidAmount: number; pendingAmount: number;
}
export interface PaymentAgreementInstallment {
  id?: string; installmentNo?: number; dueDate: string; amount: number; paidAmount?: number;
  computedStatus?: AgreementInstallmentStatus;
  periodApplications?: Array<{
    paymentId: string; periodId: string; month: number; year: number; periodConcept?: string | null;
    aliquotDate?: string | null;
    amount: number; coveredAmount: number; totalAmount: number; status: 'PAID' | 'PARTIAL' | 'PENDING';
  }>;
}
export interface PaymentAgreement {
  id: string; ownerId: string; ownerName: string; apartmentNumber: string;
  agreementNumber: string; paymentPlanType: 'MONTHLY' | 'CUSTOM'; totalAmount: number;
  originalAmount?: number; initialPaymentAmount?: number;
  paidAmount?: number; pendingAmount?: number; installmentsTotal?: number; overdueInstallments?: number;
  status: AgreementStatus; notarizedAt: string; notaryReference?: string | null;
  notarizedDocumentUrl?: string | null; notes?: string | null;
  periods?: Array<{ id: string; paymentId: string; amount: number; month: number; year: number; periodConcept?: string }>;
  installments?: PaymentAgreementInstallment[]; createdAt: string;
  balanceApplications?: Array<{
    id: string; installmentId: string; balanceId: string; amount: number; appliedAt: string;
    installmentNo: number; dueDate: string; sourceTransactionId?: string; sourcePaymentDate?: string;
  }>;
  initialBalanceApplications?: Array<{ id: string; balanceId: string; amount: number; appliedAt: string }>;
  initialPaymentTransaction?: {
    id: string; transactionId: string; amount: number; paymentDate: string; sourceReference?: string | null;
    notes?: string | null; proofUrl?: string | null; proofPublicId?: string | null; createdAt: string;
    allocations?: Array<{ id: string; paymentId: string; periodId: string; amount: number; totalAmount?: number | null; month?: number | null; year?: number | null; periodConcept?: string | null }>;
  } | null;
}
export type AdvancePaymentStatus = 'ACTIVE' | 'PARTIALLY_USED' | 'CONSUMED' | 'CANCELLED';
export type AdvancePaymentDiscountType = 'NONE' | 'PERCENTAGE' | 'FIXED';
export interface AdvancePaymentDetail {
  id: string; paymentId: string; periodId: string; originalAmount: number; discountAmount: number;
  coveredAmount: number; appliedAt: string; status: 'COVERED' | 'REVERSED'; month: number; year: number; periodConcept?: string;
}
export interface AdvancePayment {
  id: string; ownerId: string; ownerName: string; apartmentNumber: string; paymentDate: string;
  periodsTotal: number; periodsUsed: number; periodsPending: number; baseAmount: number; grossAmount?: number;
  discountType: AdvancePaymentDiscountType; discountValue?: number; discountTotal: number; finalAmount: number;
  availableAmount: number; proofUrl?: string | null; proofPublicId?: string | null; sourceReference?: string | null;
  notes?: string | null; status: AdvancePaymentStatus; registeredByEmail?: string | null; createdAt: string; updatedAt?: string;
  details?: AdvancePaymentDetail[];
}
export interface AdvancePaymentOwnerContext {
  owner: CondoOwner; hasMora: boolean; hasActiveAgreement: boolean; activeAgreements: Array<{ id: string; agreementNumber: string }>;
  billingMode: CondoBillingMode; fixedFeeValue: number; advances: AdvancePayment[];
}
export type DiscountConfigurationStatus = 'ACTIVE' | 'PARTIALLY_USED' | 'CONSUMED' | 'CANCELLED';
export type DiscountConfigurationDiscountType = 'NONE' | 'PERCENTAGE' | 'FIXED';
export interface DiscountConfigurationDetail {
  id: string; paymentId: string; periodId: string; originalAmount: number; discountAmount: number;
  coveredAmount: number; appliedAt: string; status: 'COVERED' | 'REVERSED'; month: number; year: number; periodConcept?: string;
}
export interface DiscountConfiguration {
  id: string; ownerId: string; ownerName: string; apartmentNumber: string;
  periodsTotal: number; periodsUsed: number; periodsPending: number; baseAmount: number; grossAmount?: number;
  discountType: DiscountConfigurationDiscountType; discountValue?: number; discountTotal: number;
  reservedAmount: number; availableReservedAmount: number; notes?: string | null; status: DiscountConfigurationStatus;
  createdAt: string; updatedAt?: string;
  details?: DiscountConfigurationDetail[];
  reservations?: Array<{ id: string; balanceId: string; reservedAmount: number; consumedAmount: number; availableAmount: number; status: string; sourceTransactionId?: string; createdAt: string }>;
}
export interface DiscountConfigurationOwnerContext {
  owner: CondoOwner; hasMora: boolean; hasActiveAgreement: boolean;
  activeAgreements: Array<{ id: string; agreementNumber: string }>;
  billingMode: CondoBillingMode; fixedFeeValue: number; availableBalance: number; configurations: DiscountConfiguration[];
}
export type AliquotEmailSendStatus = 'NOT_SENT' | 'QUEUED' | 'SENDING' | 'SENT' | 'FAILED' | 'SKIPPED_NO_EMAIL';

export interface PaymentExtra {
  id: string;
  paymentId: string;
  amount: number;
  notes: string;
  createdAt: string;
}

export interface AliquotPaymentRecord {
  id: string;
  paymentTransactionId?: string | null;
  paymentId?: string;
  ownerId?: string;
  periodId?: string;
  amount: number;
  amountForPeriod: number;
  amountForMora: number;
  paymentDate: string;
  proofUrl?: string;
  proofPublicId?: string;
  notes?: string;
  sourceType: 'MANUAL' | 'OCR' | 'PROOF' | 'BANK_MOVEMENT' | 'OWNER_REQUEST' | 'DIRECT_MORA' | 'IMPORT' | 'BALANCE';
  sourceReference?: string | null;
  sourceLabel?: string;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
  month?: number;
  year?: number;
  appliedMoraPeriods?: ResidentAppliedMoraPeriod[];
  moraDetailAvailable?: boolean;
  createdAt: string;
}

export interface ResidentAppliedMoraPeriod {
  id: string;
  amount: number;
  paymentDate: string;
  debtPaymentId?: string | null;
  debtMonth?: number | null;
  debtYear?: number | null;
  debtTotalAmount?: number | null;
  debtCurrentPending?: number | null;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
}

export type ResidentStatementMovementType = 'CHARGE' | 'PAYMENT' | 'MORA';

export interface ResidentStatementHistoryRow {
  movementType: ResidentStatementMovementType;
  paymentId?: string | null;
  recordId?: string | null;
  movementDate: string;
  month?: number | null;
  year?: number | null;
  status?: PaymentStatus | null;
  isHistorical?: boolean;
  chargedAmount: number;
  paidAmount: number;
  periodPaidAmount?: number;
  amountForPeriod: number;
  amountForMora: number;
  paidByAdvance?: boolean;
  paidByDiscountConfiguration?: boolean;
  discountConfigurationId?: string | null;
  paidByBalance?: boolean;
  balanceApplications?: Array<{
    balanceId: string; sourceTransactionId: string; sourcePaymentDate: string; amount: number;
  }>;
  paidByAgreement?: boolean;
  agreementNumber?: string | null;
  agreementInitialPaymentAmount?: number;
  agreementPaymentAmount?: number;
  advanceDiscountAmount?: number;
  advanceCoveredAmount?: number;
  discountConfigurationDiscountAmount?: number;
  discountConfigurationCoveredAmount?: number;
  notes?: string | null;
  proofUrl?: string | null;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  legacyNotice?: string | null;
  createdAt: string;
}

export interface ResidentStatement {
  owner: CondoOwner;
  summary: {
    totalCharged: number;
    totalPaid: number;
    totalAppliedToPeriod: number;
    totalAppliedToMora: number;
    pendingAmount: number;
    currentMora: number;
    periodPending?: number;
    overduePeriodPending?: number;
    unassignedMoraAmount?: number;
    creditBalance?: number;
  };
  debtPeriods: CondoMoraPeriod[];
  isDebtFree: boolean;
  canIssueNoDebtCertificate: boolean;
  history: ResidentStatementHistoryRow[];
  paymentRecords: AliquotPaymentRecord[];
}

export interface PaymentTransactionPeriodApplication {
  id: string;
  paymentRecordId?: string;
  paymentId: string;
  amount: number;
  amountForPeriod: number;
  amountForMora: number;
  pendingAmount?: number | null;
  paymentDate: string;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  month?: number | null;
  year?: number | null;
}

export interface PaymentTransactionMoraApplication {
  id: string;
  amount: number;
  paymentDate: string;
  paymentType: 'ALIQUOT_EXCESS' | 'DIRECT';
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  debtPaymentId?: string | null;
  debtMonth?: number | null;
  debtYear?: number | null;
  debtTotalAmount?: number | null;
  debtCurrentPending?: number | null;
}

export interface PaymentTransactionAgreementPeriodApplication {
  id: string;
  applicationId?: string;
  periodId: string;
  paymentId: string;
  month?: number | null;
  year?: number | null;
  periodConcept?: string | null;
  amount: number;
  totalAmount?: number | null;
  status?: 'PAID' | 'PARTIAL' | 'PENDING' | string;
}

export interface AliquotPaymentTransaction {
  id: string;
  ownerId: string;
  ownerName: string;
  apartmentNumber: string;
  amount: number;
  amountForPeriod: number;
  amountForMora: number;
  amountForAgreement?: number;
  amountForAgreementInitial?: number;
  amountForBalance?: number;
  unappliedAmount: number;
  paymentDate: string;
  paymentMethod?: string;
  proofUrl?: string | null;
  proofPublicId?: string | null;
  notes?: string | null;
  sourceType: 'MANUAL' | 'OCR' | 'PROOF' | 'BANK_MOVEMENT' | 'OWNER_REQUEST' | 'DIRECT_MORA' | 'IMPORT' | 'ADVANCE_PAYMENT' | 'AGREEMENT_INITIAL';
  isAdvancePayment?: boolean;
  advancePayment?: AdvancePayment;
  sourceReference?: string | null;
  isHistoricalAgreement?: boolean;
  ownerPaymentRequestId?: string | null;
  registeredBy?: string | null;
  registeredByEmail?: string | null;
  billingProfileId?: string | null;
  billingProfileType?: BillingProfileMode | null;
  billingIdentificationType?: BillingIdentificationType | null;
  billingIdentificationNumber?: string | null;
  billingName?: string | null;
  billingEmail?: string | null;
  billingPhone?: string | null;
  billingAddress?: string | null;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
  periodApplications: PaymentTransactionPeriodApplication[];
  moraApplications: PaymentTransactionMoraApplication[];
  agreementApplications?: Array<{
    id: string;
    installmentId: string;
    agreementId: string;
    agreementNumber: string;
    installmentNo: number;
    dueDate: string;
    amount: number;
    pendingAmount?: number | null;
    periodApplications?: PaymentTransactionAgreementPeriodApplication[];
  }>;
  initialAgreementNumber?: string | null;
  initialAgreementApplications?: Array<{
    id: string; agreementId: string; agreementNumber: string; amount: number; paymentDate: string;
    allocations?: Array<{ id: string; paymentId: string; periodId: string; amount: number; totalAmount?: number | null; month?: number | null; year?: number | null; periodConcept?: string | null }>;
  }>;
  balanceCredits?: Array<{ id: string; originalAmount: number; availableAmount: number; status: 'ACTIVE' | 'CONSUMED' | 'REVERSED' }>;
  balanceApplications?: Array<{ id: string; balanceId: string; paymentId: string; periodId: string; paymentRecordId?: string | null; amount: number; month?: number | null; year?: number | null }>;
  balanceDiscountConfigurationReservations?: Array<{
    id: string; balanceId: string; configurationId: string; month?: number | null; year?: number | null;
    discountType: DiscountConfigurationDiscountType; originalAmount: number; discountAmount: number;
    coveredAmount: number; status: DiscountConfigurationStatus; appliedAt: string;
  }>;
  hasDetails?: boolean;
  hasBalanceApplications?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AliquotPaymentTransactionsResponse {
  rows: AliquotPaymentTransaction[];
  summary: {
    totalAmount: number;
    totalForPeriod: number;
    totalForMora: number;
    totalForAgreement?: number;
    totalForBalance?: number;
    totalUnapplied: number;
  };
}

export interface OwnerPaymentRequest {
  id: string;
  paymentId: string;
  ownerId: string;
  periodId: string;
  periodType?: CondoPeriodType;
  amount: number;
  amountForPeriod: number;
  amountForMora: number;
  paymentDate: string;
  proofUrl: string;
  notes?: string | null;
  status: RequestStatus;
  reviewNotes?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
  ownerName?: string;
  unitNumber?: string;
  currentMoraAmount?: number;
  month?: number;
  year?: number;
  reviewedByEmail?: string | null;
}

export interface AliquotPayment {
  id: string; periodId: string; ownerId: string;
  /** Transacción creada al registrar un abono manual. */
  paymentTransactionId?: string;
  aliquotAmount: number; moraAtBilling: number;
  extrasTotal: number;
  totalDue: number;
  amountPaid: number; paymentDate?: string;
  proofUrl?: string; proofPublicId?: string;
  paidByAdvance?: boolean;
  paidByDiscountConfiguration?: boolean;
  paidByBalance?: boolean;
  advancePaymentId?: string | null;
  discountConfigurationId?: string | null;
  dataOrigin?: CondoDataOrigin;
  isLegacy?: boolean;
  isHistorical?: boolean;
  legacyNotice?: string | null;
  /** Señala que este período estuvo vencido y luego fue cubierto como mora. */
  wasOverdue?: boolean;
  moraPaymentProofs?: Array<{
    id: string;
    amount: number;
    paymentDate: string;
    debtPaymentId?: string | null;
    debtMonth?: number | null;
    debtYear?: number | null;
    aliquotPaymentRecordId?: string | null;
    paymentTransactionId?: string | null;
    proofUrl?: string;
    dataOrigin?: CondoDataOrigin;
    isLegacy?: boolean;
    legacyNotice?: string | null;
    notes?: string;
  }>;
  moraPaymentProofsCount?: number;
  moraPaymentRecordIds?: string[];
  paymentRecordId?: string;
  paymentRecords?: AliquotPaymentRecord[];
  paymentRecordsCount?: number;
  status: PaymentStatus; notes?: string;
  emailSendStatus?: AliquotEmailSendStatus;
  emailDispatchId?: string;
  emailBatchId?: string;
  emailSentAt?: string;
  emailLastAttemptAt?: string;
  emailAttemptCount?: number;
  emailLastError?: string;
  emailSentBy?: string;
  emailLastRecipient?: string;
  createdAt: string; updatedAt: string;
  owner?: CondoOwner;
  period?: CondoExpensePeriod;
  extras: PaymentExtra[];
}

export interface OcrExtractedData {
  raw_text?: string;
  payment_type?: string;
  amount?: number | null;
  currency?: string | null;
  date?: string | null;
  reference_number?: string | null;
  origin_account?: string | null;
  destination_account?: string | null;
  bank?: string | null;
  sender_name?: string | null;
  receiver_name?: string | null;
  confidence_score?: number | null;
  matched_template?: string | null;
}

export interface OcrOwnerMatch {
  paymentId: string;
  paymentStatus: PaymentStatus;
  aliquotAmount: number;
  moraAtBilling: number;
  amountPaid: number;
  totalDue: number;
  owner: Pick<CondoOwner, 'id' | 'fullName' | 'apartmentNumber'>;
  matchReason?: string;
}

export interface OcrScanResult {
  success?: boolean;
  filename: string;
  extractedData: OcrExtractedData;
  cacheHit?: boolean;
  fastPath?: boolean;
  error?: string | null;
  matches: OcrOwnerMatch[];
  suggestedMatches?: OcrOwnerMatch[];
}

export interface MovementImportTransaction {
  id: string;
  rowNumber?: number;
  paymentDate: string;
  amount: number;
  description: string;
  movementReference?: string;
  duplicateMovementReference?: boolean;
  duplicateMessage?: string;
  rawColumns?: Record<string, unknown>;
  matchConfidence?: number;
  matchReason?: string;
  matches: OcrOwnerMatch[];
  suggestedMatches?: OcrOwnerMatch[];
}

export interface MovementImportResult {
  filename: string;
  proofUrl: string;
  proofPublicId: string;
  transactions: MovementImportTransaction[];
}

// ── Condominium Expense Items ────────────────────────────────
export type ExpenseCategory = 'MAINTENANCE' | 'SECURITY' | 'CLEANING' | 'UTILITIES' | 'ADMINISTRATION' | 'OTHER';
export type ExpenseType = 'FIXED' | 'VARIABLE';

export interface CondoExpenseItem {
  id: string;
  name: string;
  description?: string;
  category: ExpenseCategory;
  expenseType: ExpenseType;
  amount: number;
  isActive: boolean;
  isRecurring: boolean;
  displayOrder: number;
  createdAt: string;
}

export interface CondoExpenseItemsResponse {
  items: CondoExpenseItem[];
  totalFixed: number;
  totalVariable: number;
  total: number;
}

export interface CondoPeriodExpenseItem {
  id: string;
  expenseItemId?: string;
  name: string;
  category: ExpenseCategory;
  expenseType: ExpenseType;
  amount: number;
  notes?: string;
  createdAt: string;
}

// ── Gastos administrativos reales ────────────────────────────
export type CondoAdminExpenseType = 'ADMINISTRATIVE' | 'BUILDING_SERVICE' | 'MAINTENANCE' | 'OTHER';
export type CondoAdminExpenseCategory =
  'MAINTENANCE' | 'SECURITY' | 'CLEANING' | 'UTILITIES' |
  'ADMINISTRATION' | 'REPAIR' | 'SUPPLIES' | 'OTHER';
export type CondoAdminPaymentMethod = 'CASH' | 'TRANSFER' | 'CARD' | 'CHECK' | 'OTHER';

export interface CondoAdminExpense {
  id: string;
  expenseDate: string;
  expenseType: CondoAdminExpenseType;
  category: CondoAdminExpenseCategory;
  vendor: string;
  description: string;
  amount: number;
  paymentMethod: CondoAdminPaymentMethod;
  receiptUrl: string;
  receiptPublicId: string;
  notes?: string;
  registeredBy?: string;
  registeredByEmail?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CondoAdminExpenseListResponse {
  items: CondoAdminExpense[];
  total: number;
}

export interface CondoAdminExpenseSummary {
  year: number;
  month: number;
  total: number;
  count: number;
  administrative: number;
  building_services: number;
  maintenance: number;
  other: number;
  latest: CondoAdminExpense[];
}

// ── Fondos de Reserva ────────────────────────────────────────────────
export type FundEntryType = 'PROVISION' | 'EXPENDITURE' | 'WRITE_OFF' | 'ADJUSTMENT' | 'REVERSAL';

export interface ProvisionCatalogItem {
  id: string;
  name: string;
  description: string;
  calc_type: 'PERCENTAGE' | 'FIXED' | 'VARIABLE';
  value: number;
  is_active: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CondoFundEntry {
  id: string;
  fund_type: string;
  provision_id?: string;
  provision_name?: string;
  amount: number;
  entry_type: FundEntryType;
  period_id?: string;
  description: string;
  entry_date: string;
  registered_by?: string;
  registered_by_email?: string;
  running_balance?: number;
  created_at: string;
}

export interface CondoFundFacet {
  id: string;
  name: string;
  is_active: boolean;
  balance: number;
  last_entries: CondoFundEntry[];
}
export type CondoFundSummary = Record<string, CondoFundFacet>;

// ── Libro de Ingresos y Egresos ──────────────────────────────────
export interface BalancePeriodIngresos {
  total_billed: number; total_collected: number;
  total_payments: number; paid_count: number; collection_pct: number;
}
export interface BalancePeriodEgresos {
  items: { name: string; category: string; expense_type: string; amount: number }[];
  provisions: { provision_id?: string; name: string; amount: number }[];
  admin_items?: { id: string; expenseDate: string; expenseType: string; category: string; vendor: string; description: string; amount: number; receiptUrl: string }[];
  total_admin_expenses?: number;
  total_operating_expenses?: number;
  total_expenses: number; total_provisions: number; grand_total: number;
}
export interface BalancePeriodRow {
  period: { id: string; month: number; year: number; status: string; generated_at?: string };
  ingresos: BalancePeriodIngresos;
  egresos: BalancePeriodEgresos;
  fund_moves: CondoFundEntry[];
  balance: number;
  cumulative: number;
}
export interface BalanceReport {
  rows: BalancePeriodRow[];
  summary: { total_billed: number; total_collected: number; total_expenses: number;
             total_admin_expenses?: number; total_operating_expenses?: number;
             total_provisions: number; grand_total: number; net_result: number; };
  funds: Record<string, { name: string; balance: number }>;
}
