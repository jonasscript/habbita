import { Injectable } from '@angular/core';
import { Observable, of, shareReplay, tap } from 'rxjs';
import { ApiService } from '../../core/services/api.service';
import {
  AliquotPayment, AliquotPaymentTransaction, AliquotPaymentTransactionsResponse, BalanceReport, CondoAdminExpense, CondoAdminExpenseListResponse, CondoAdminExpenseSummary,
  CondoAdminExpenseCategory, CondoAdminExpenseType, CondoAdminPaymentMethod,
  CondoConfig, CondoExpenseItem, CondoExpenseItemsResponse,
  CondoExpensePeriod, CondoFundEntry, CondoFundSummary, CondoOwner, CondoOwnerPaymentHistoryReport, CondoPeriodExpenseItem,
  CondoPeriodFixedFee, MovementImportResult, OcrScanResult, PaymentExtra, ProvisionCatalogItem,
  OwnerPaymentRequest, ResidentStatement, PaymentAgreement, PaymentAgreementEligiblePeriod,
  AdvancePayment, AdvancePaymentOwnerContext, AdvancePaymentDiscountType,
  DiscountConfiguration, DiscountConfigurationOwnerContext, DiscountConfigurationDiscountType, BillingDataPayload, BillingProfile,
} from '../models/models';

export interface AliquotEmailJobStatus {
  jobId: string | null;
  batchId: string | null;
  status: 'IDLE' | 'QUEUED' | 'RUNNING' | 'DONE' | 'DONE_WITH_ERRORS' | 'FAILED' | 'EMPTY';
  total: number;
  sent: number;
  failed: number;
  queued: number;
  skipped: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AliquotEmailOptions {
  includeBalance?: boolean;
}

export interface AprovicPendingImportResult {
  file: string;
  completeFile?: string | null;
  pendingFile?: string | null;
  dryRun: boolean;
  completePeriods?: number;
  pendingPeriods?: number;
  pendingDebtRows?: number;
  periods: number;
  periodsUpserted?: number;
  periodsClosed?: number;
  activeOwners: number;
  pendingOwners: number;
  ownersWithoutPending: number;
  obligationRows: number;
  fixedFeeSnapshots: number;
  paymentsToUpsert: number;
  paymentsUpserted?: number;
  paymentRecordsToInsert: number;
  paymentRecordsInserted?: number;
  paidPayments: number;
  overduePayments: number;
  partialPayments: number;
  totalPortfolioDebt: number;
  unappliedDebtTotal: number;
  ownersMoraRecalculated?: number;
}

export interface AprovicPeriodsImportResult {
  file: string;
  dryRun: boolean;
  periods: number;
  periodsUpserted?: number;
  regularPeriods: number;
  extraordinaryPeriods: number;
  latestRegularAmount: number;
  firstPeriod?: string | null;
  lastPeriod?: string | null;
  activeOwners?: number;
  fixedFeeSnapshots?: number;
  paymentsGenerated?: number;
  periodsApproved?: number;
}

export interface AgreementImportInstallmentInput {
  installmentNo?: number;
  dueDate: string;
  amount: number;
}

export interface AgreementImportTableInput {
  unitNumber: string;
  installments: AgreementImportInstallmentInput[];
}

export interface AgreementImportResult {
  preview: boolean;
  inserted: boolean;
  requiresConfirmation: boolean;
  fileName: string;
  sourceReference: string;
  operationStartDate: string;
  owners: Array<Record<string, unknown>>;
  totals: Record<string, number>;
}

@Injectable({ providedIn: 'root' })
export class CondominiumService extends ApiService {
  private configRequest$?: Observable<CondoConfig>;

  // Config
  getConfig(): Observable<CondoConfig> {
    if (!this.configRequest$) {
      this.configRequest$ = this.get<CondoConfig>('/condominium/config')
        .pipe(shareReplay({ bufferSize: 1, refCount: false }));
    }
    return this.configRequest$;
  }

  saveConfig(data: Partial<CondoConfig>): Observable<CondoConfig> {
    return this.put<CondoConfig>('/condominium/config', data)
      .pipe(tap(config => this.cacheConfig(config)));
  }

  uploadConfigLogo(file: File): Observable<CondoConfig> {
    const formData = new FormData();
    formData.append('file', file);
    return this.postFormData<CondoConfig>('/condominium/config/logo', formData)
      .pipe(tap(config => this.cacheConfig(config)));
  }

  private cacheConfig(config: CondoConfig) {
    this.configRequest$ = of(config).pipe(shareReplay({ bufferSize: 1, refCount: false }));
  }

  // Expense Items
  getExpenseItems(): Observable<CondoExpenseItemsResponse> { return this.get('/condominium/expense-items'); }
  createExpenseItem(data: Partial<CondoExpenseItem>): Observable<CondoExpenseItem> { return this.post('/condominium/expense-items', data); }
  updateExpenseItem(id: string, data: Partial<CondoExpenseItem>): Observable<CondoExpenseItem> { return this.put(`/condominium/expense-items/${id}`, data); }
  toggleExpenseItem(id: string): Observable<CondoExpenseItem> { return this.patch(`/condominium/expense-items/${id}/toggle`, {}); }
  deleteExpenseItem(id: string): Observable<void> { return this.delete(`/condominium/expense-items/${id}`); }

  // Real administrative expenses
  getAdminExpenses(filters?: {
    year?: number; month?: number; date_from?: string; date_to?: string;
    type?: CondoAdminExpenseType; category?: CondoAdminExpenseCategory; limit?: number;
  }): Observable<CondoAdminExpenseListResponse> {
    return this.get('/condominium/admin-expenses', filters);
  }
  getAdminExpenseSummary(filters?: { year?: number; month?: number }): Observable<CondoAdminExpenseSummary> {
    return this.get('/condominium/admin-expenses/summary', filters);
  }
  createAdminExpense(data: {
    expenseDate: string;
    expenseType: CondoAdminExpenseType;
    category: CondoAdminExpenseCategory;
    vendor: string;
    description: string;
    amount: number;
    paymentMethod: CondoAdminPaymentMethod;
    notes?: string;
  }, receipt: File): Observable<CondoAdminExpense> {
    const formData = new FormData();
    formData.append('file', receipt);
    Object.entries(data).forEach(([key, value]) => {
      if (value !== undefined && value !== null) formData.append(key, String(value));
    });
    return this.postFormData('/condominium/admin-expenses', formData);
  }
  updateAdminExpense(id: string, data: Partial<{
    expenseDate: string;
    expenseType: CondoAdminExpenseType;
    category: CondoAdminExpenseCategory;
    vendor: string;
    description: string;
    amount: number;
    paymentMethod: CondoAdminPaymentMethod;
    notes: string;
  }>, receipt?: File | null): Observable<CondoAdminExpense> {
    if (receipt) {
      const formData = new FormData();
      formData.append('file', receipt);
      Object.entries(data).forEach(([key, value]) => {
        if (value !== undefined && value !== null) formData.append(key, String(value));
      });
      return this.patchFormData(`/condominium/admin-expenses/${id}`, formData);
    }
    return this.patch(`/condominium/admin-expenses/${id}`, data);
  }
  deleteAdminExpense(id: string): Observable<void> { return this.delete(`/condominium/admin-expenses/${id}`); }

  // Owners
  getOwners(activeOnly = false, filters?: { search?: string; page?: number; limit?: number }): Observable<{
    owners: CondoOwner[];
    totalParticipationPct: number;
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
  }> {
    return this.get('/condominium/owners', { activeOnly, ...filters });
  }
  createOwner(data: Partial<CondoOwner>): Observable<CondoOwner> { return this.post('/condominium/owners', data); }
  importOwners(file: File): Observable<{ inserted: number; updated: number; errors: { row: number; unit: string; reason: string }[] }> {
    const fd = new FormData();
    fd.append('file', file);
    return this.postFormData('/condominium/owners/import', fd);
  }
  updateOwner(id: string, data: Partial<CondoOwner>): Observable<CondoOwner> { return this.patch(`/condominium/owners/${id}`, data); }
  toggleOwner(id: string): Observable<CondoOwner> { return this.patch(`/condominium/owners/${id}/toggle`, {}); }
  deleteOwner(id: string): Observable<void> { return this.delete(`/condominium/owners/${id}`); }
  adjustMora(id: string, amount: number, operation: 'ADD' | 'SUBTRACT' | 'SET', notes?: string): Observable<CondoOwner> {
    return this.patch(`/condominium/owners/${id}/mora`, { amount, operation, notes });
  }
  getOwnerPaymentHistoryReport(filters?: {
    ownerId?: string; dateFrom?: string; dateTo?: string;
  }): Observable<CondoOwnerPaymentHistoryReport> {
    return this.get('/condominium/owners/payment-history', filters);
  }
  getResidentStatement(ownerId: string, filters?: {
    dateFrom?: string; dateTo?: string; movementType?: 'ALL' | 'CHARGE' | 'PAYMENT' | 'MORA';
    sortBy?: 'date' | 'amount' | 'period' | 'type'; sortDir?: 'asc' | 'desc';
  }): Observable<ResidentStatement> {
    return this.get(`/condominium/owners/${ownerId}/statement`, filters);
  }
  getPaymentTransactions(filters?: {
    ownerId?: string; dateFrom?: string; dateTo?: string;
  }): Observable<AliquotPaymentTransactionsResponse> {
    return this.get('/condominium/payment-transactions', filters);
  }
  getPaymentTransaction(id: string): Observable<AliquotPaymentTransaction> {
    return this.get(`/condominium/payment-transactions/${id}`);
  }
  getAgreements(filters?: { ownerId?: string; status?: 'ACTIVE' | 'COMPLETED' | 'CANCELLED' }): Observable<PaymentAgreement[]> {
    return this.get('/condominium/agreements', filters);
  }
  getAgreement(id: string): Observable<PaymentAgreement> { return this.get(`/condominium/agreements/${id}`); }
  updateAgreement(id: string, agreementNumber: string, notarizedDocument?: File | null): Observable<{
    id: string; agreementNumber: string; notarizedDocumentUrl?: string | null; notarizedDocumentPublicId?: string | null;
  }> {
    const formData = new FormData();
    formData.append('agreementNumber', agreementNumber);
    if (notarizedDocument) formData.append('notarizedDocument', notarizedDocument);
    return this.postFormData(`/condominium/agreements/${id}`, formData);
  }
  applyAgreementBalance(id: string, amount: number): Observable<{
    applications: Array<{ id: string; installmentId: string; balanceId: string; amount: number }>;
    balanceUsed: number; remainingBalance: number;
  }> {
    return this.post(`/condominium/agreements/${id}/apply-balance`, { amount });
  }
  getAgreementEligiblePeriods(ownerId: string): Observable<PaymentAgreementEligiblePeriod[]> {
    return this.get(`/condominium/agreements/eligible-periods/${ownerId}`);
  }
  getAgreementOwnerContext(ownerId: string): Observable<{ availableBalance: number }> {
    return this.get(`/condominium/agreements/owner-context/${ownerId}`);
  }
  createAgreement(data: {
    ownerId: string; agreementNumber: string; paymentPlanType: 'MONTHLY' | 'CUSTOM'; periodIds: string[];
    installments: Array<{ dueDate: string; amount: number }>; notarizedAt: string;
    initialPaymentAmount?: number;
    notaryReference?: string | null; notes?: string | null;
  }, notarizedDocument: File, initialPayment?: {
    paymentDate: string; sourceReference?: string | null; paymentNotes?: string | null; proof?: File | null; billingData?: BillingDataPayload;
  }): Observable<{ id: string; agreementNumber: string; totalAmount: number; initialPaymentTransactionId?: string | null }> {
    const formData = new FormData();
    formData.append('notarizedDocument', notarizedDocument);
    formData.append('ownerId', data.ownerId);
    formData.append('agreementNumber', data.agreementNumber);
    formData.append('paymentPlanType', data.paymentPlanType);
    formData.append('periodIds', JSON.stringify(data.periodIds));
    formData.append('installments', JSON.stringify(data.installments));
    formData.append('notarizedAt', data.notarizedAt);
    formData.append('initialPaymentAmount', String(data.initialPaymentAmount ?? 0));
    if (data.notaryReference) formData.append('notaryReference', data.notaryReference);
    if (data.notes) formData.append('notes', data.notes);
    if (initialPayment) {
      formData.append('initialPaymentDate', initialPayment.paymentDate);
      if (initialPayment.sourceReference) formData.append('initialPaymentReference', initialPayment.sourceReference);
      if (initialPayment.paymentNotes) formData.append('initialPaymentNotes', initialPayment.paymentNotes);
      if (initialPayment.billingData) formData.append('billingData', JSON.stringify(initialPayment.billingData));
      if (initialPayment.proof) formData.append('initialPaymentProof', initialPayment.proof);
    }
    return this.postFormData(initialPayment ? '/condominium/agreements/with-initial-payment' : '/condominium/agreements', formData);
  }
  importAgreementsFromExcel(
    file: File,
    tables: AgreementImportTableInput[],
    confirm = false,
    sourceReference?: string,
  ): Observable<AgreementImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('tables', JSON.stringify(tables));
    formData.append('confirm', String(confirm));
    if (sourceReference) formData.append('sourceReference', sourceReference);
    return this.postFormData<AgreementImportResult>('/condominium/agreements/import-excel', formData);
  }
  getAdvancePaymentOwnerContext(ownerId: string): Observable<AdvancePaymentOwnerContext> {
    return this.get(`/condominium/advance-payments/owner/${ownerId}`);
  }
  getAdvancePayments(ownerId?: string): Observable<AdvancePayment[]> {
    return this.get('/condominium/advance-payments', ownerId ? { ownerId } : undefined);
  }
  getAdvancePayment(id: string): Observable<AdvancePayment> { return this.get(`/condominium/advance-payments/${id}`); }
  createAdvancePayment(data: {
    ownerId: string; paymentDate: string; periods: number; baseAmount?: number; discountType: AdvancePaymentDiscountType; amountPaid: number;
    discountValue?: number; sourceReference?: string; notes?: string; file?: File | null;
  }): Observable<AdvancePayment> {
    const formData = new FormData();
    Object.entries(data).forEach(([key, value]) => {
      if (key !== 'file' && value !== undefined && value !== null) formData.append(key, String(value));
    });
    if (data.file) formData.append('file', data.file);
    return this.postFormData('/condominium/advance-payments', formData);
  }
  getDiscountConfigurationOwnerContext(ownerId: string): Observable<DiscountConfigurationOwnerContext> {
    return this.get(`/condominium/discount-configurations/owner/${ownerId}`);
  }
  getDiscountConfigurations(ownerId?: string): Observable<DiscountConfiguration[]> {
    return this.get('/condominium/discount-configurations', ownerId ? { ownerId } : undefined);
  }
  getDiscountConfiguration(id: string): Observable<DiscountConfiguration> { return this.get(`/condominium/discount-configurations/${id}`); }
  createDiscountConfiguration(data: {
    ownerId: string; periods: number; baseAmount?: number; discountType: DiscountConfigurationDiscountType;
    discountValue?: number; notes?: string;
  }): Observable<DiscountConfiguration> {
    return this.post('/condominium/discount-configurations', data);
  }
  createAnnualDiscountPayments(data: {
    paymentDate: string; periodYear?: number; periods?: number;
    discountType: DiscountConfigurationDiscountType; discountValue?: number;
    applyHistoricalPeriods?: boolean; sourceReference?: string; notes?: string;
    owners: Array<{ ownerId?: string; unitNumber?: string; baseAmount?: number; amountPaid?: number; notes?: string }>;
  }): Observable<{
    paymentDate: string; periodYear: number; totalOwners: number;
    owners: Array<{
      ownerId: string; unitNumber: string; transactionId: string;
      baseAmount: number; discountTotal: number; amountPaid: number;
      historicalApplications: number; periodsPending: number;
    }>;
  }> {
    return this.post('/condominium/annual-discount-payments', data);
  }
  downloadNoDebtCertificate(ownerId: string): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/owners/${ownerId}/no-debt-certificate.pdf`, { responseType: 'blob' });
  }
  downloadDebtCertificate(ownerId: string): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/owners/${ownerId}/debt-certificate.pdf`, { responseType: 'blob' });
  }

  // Periods
  getPeriods(): Observable<CondoExpensePeriod[]> { return this.get('/condominium/periods'); }
  getPeriod(id: string): Observable<CondoExpensePeriod> { return this.get(`/condominium/periods/${id}`); }
  getPeriodExpenseItems(id: string): Observable<CondoPeriodExpenseItem[]> { return this.get(`/condominium/periods/${id}/expense-items`); }
  createPeriod(data: {
    month: number;
    year: number;
    periodType?: 'REGULAR' | 'EXTRAORDINARY';
    periodConcept?: string;
    items?: { expenseItemId?: string | null; name?: string; category?: string; expenseType?: string; amount: number }[];
    variableExpenses?: number;
    variableNotes?: string;
    notes?: string;
    defaultFixedFee?: number;
    provisionIds?: string[];
    provisionAmounts?: Record<string, number>;
  }): Observable<CondoExpensePeriod> {
    return this.post('/condominium/periods', data);
  }
  updatePeriod(id: string, data: any): Observable<CondoExpensePeriod> { return this.patch(`/condominium/periods/${id}`, data); }
  getPeriodFixedFees(id: string): Observable<CondoPeriodFixedFee[]> { return this.get(`/condominium/periods/${id}/fixed-fees`); }
  updatePeriodFixedFees(id: string, data: {
    defaultFixedFee?: number;
    fees?: { ownerId: string; amount: number; notes?: string | null }[];
  }): Observable<CondoPeriodFixedFee[]> { return this.patch(`/condominium/periods/${id}/fixed-fees`, data); }
  generateAliquots(id: string): Observable<CondoExpensePeriod> { return this.post(`/condominium/periods/${id}/generate`, {}); }
  sendAliquotEmails(id: string, options: AliquotEmailOptions = {}): Observable<AliquotEmailJobStatus> {
    return this.post(`/condominium/periods/${id}/send-emails`, options);
  }
  getAliquotEmailJob(id: string): Observable<AliquotEmailJobStatus> {
    return this.get(`/condominium/periods/${id}/email-job`);
  }
  sendAliquotEmail(id: string, paymentId: string, options: AliquotEmailOptions = {}): Observable<{
    sent: number; paymentId: string; ownerEmail: string; ownerName: string; unitNumber: string;
  }> {
    return this.post(`/condominium/periods/${id}/payments/${paymentId}/send-email`, options);
  }
  closePeriod(id: string): Observable<CondoExpensePeriod> { return this.post(`/condominium/periods/${id}/close`, {}); }
  reopenPeriod(id: string): Observable<CondoExpensePeriod> { return this.post(`/condominium/periods/${id}/reopen`, {}); }
  deletePeriod(id: string): Observable<void> { return this.delete(`/condominium/periods/${id}`); }
  importAprovicPeriods(file: File): Observable<AprovicPeriodsImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    return this.postFormData('/condominium/periods/import-aprovic-periods', formData);
  }
  importAprovicPendingPeriods(pendingFile: File): Observable<AprovicPendingImportResult> {
    const formData = new FormData();
    formData.append('pendingFile', pendingFile);
    return this.postFormData('/condominium/periods/import-aprovic-pending', formData);
  }

  // Payments
  getPayments(filters?: { ownerId?: string; periodId?: string; status?: string }): Observable<AliquotPayment[]> {
    return this.get('/condominium/payments', filters);
  }
  getPayment(id: string): Observable<AliquotPayment> { return this.get(`/condominium/payments/${id}`); }

  getBillingProfile(ownerId: string): Observable<BillingProfile> {
    return this.get(`/condominium/owners/${ownerId}/billing-profile`);
  }

  registerPayment(id: string, data: { amountPaid: number; paymentDate: string; paymentMonth: string; sourceReference?: string; notes?: string; file?: File | null; billingData?: BillingDataPayload }): Observable<AliquotPayment> {
    if (data.file) {
      const formData = new FormData();
      formData.append('file', data.file);
      formData.append('paidAmount', String(data.amountPaid));
      formData.append('paymentDate', data.paymentDate);
      if (data.sourceReference) formData.append('sourceReference', data.sourceReference);
      if (data.notes) formData.append('notes', data.notes);
      if (data.billingData) formData.append('billingData', JSON.stringify(data.billingData));
      return this.postFormData(`/condominium/payments/${id}/register`, formData);
    }

    return this.post(`/condominium/payments/${id}/register`, {
      paidAmount: data.amountPaid,
      paymentDate: data.paymentDate,
      sourceReference: data.sourceReference,
      notes: data.notes,
      billingData: data.billingData,
    });
  }

  getPaymentRequests(filters?: {
    status?: 'PENDING' | 'APPROVED' | 'REJECTED';
    ownerId?: string;
    paymentId?: string;
    periodId?: string;
  }): Observable<OwnerPaymentRequest[]> {
    return this.get('/condominium/payment-requests', filters);
  }

  reviewPaymentRequest(id: string, data: {
    status: 'APPROVED' | 'REJECTED';
    reviewNotes?: string;
    billingData?: BillingDataPayload;
  }): Observable<any> {
    return this.patch(`/condominium/payment-requests/${id}/review`, data);
  }

  uploadProof(paymentId: string, file: File, moraPaymentRecordIds?: string[], paymentRecordId?: string): Observable<AliquotPayment> {
    const formData = new FormData();
    formData.append('file', file);
    if (moraPaymentRecordIds?.length) formData.append('moraPaymentRecordIds', JSON.stringify(moraPaymentRecordIds));
    if (paymentRecordId) formData.append('paymentRecordId', paymentRecordId);
    return this.postFormData(`/condominium/payments/${paymentId}/proof`, formData);
  }

  registerMoraPayment(ownerId: string, file: File, data: { amount: number; paymentDate: string; sourceReference?: string; notes?: string; billingData?: BillingDataPayload }): Observable<any> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('amount', String(data.amount));
    formData.append('paymentDate', data.paymentDate);
    if (data.sourceReference) formData.append('sourceReference', data.sourceReference);
    if (data.notes) formData.append('notes', data.notes);
    if (data.billingData) formData.append('billingData', JSON.stringify(data.billingData));
    return this.postFormData(`/condominium/owners/${ownerId}/mora/payments`, formData);
  }

  registerOwnerPayment(ownerId: string, data: { amount: number; paymentDate: string; sourceReference?: string; notes?: string; file?: File | null; billingData?: BillingDataPayload }): Observable<any> {
    if (data.file) {
      const formData = new FormData();
      formData.append('file', data.file);
      formData.append('amount', String(data.amount));
      formData.append('paymentDate', data.paymentDate);
      if (data.sourceReference) formData.append('sourceReference', data.sourceReference);
      if (data.notes) formData.append('notes', data.notes);
      if (data.billingData) formData.append('billingData', JSON.stringify(data.billingData));
      return this.postFormData(`/condominium/owners/${ownerId}/register-payment`, formData);
    }

    return this.post(`/condominium/owners/${ownerId}/register-payment`, {
      amount: data.amount,
      paymentDate: data.paymentDate,
      sourceReference: data.sourceReference,
      notes: data.notes,
      billingData: data.billingData,
    });
  }

  scanPaymentProof(file: File, periodId: string): Observable<OcrScanResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('periodId', periodId);
    return this.postFormData('/condominium/ocr/scan', formData);
  }

  importMovementPdf(file: File, periodId: string): Observable<MovementImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('periodId', periodId);
    return this.postFormData('/condominium/movements/scan', formData);
  }

  importMovementExcel(file: File, periodId: string): Observable<MovementImportResult> {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('periodId', periodId);
    return this.postFormData('/condominium/movements/import-excel', formData);
  }

  confirmOcrPayment(paymentId: string, file: File | null, data: {
    amount: number; paymentDate: string; ocrSenderName?: string | null; ocrBank?: string | null;
    movementProofUrl?: string; movementProofPublicId?: string;
    movementSourceType?: 'OCR' | 'BANK_MOVEMENT';
    movementRowData?: Record<string, unknown>;
    billingData?: BillingDataPayload;
  }): Observable<AliquotPayment> {
    const formData = new FormData();
    if (file) formData.append('file', file);
    formData.append('amount', String(data.amount));
    formData.append('paymentDate', data.paymentDate);
    if (data.ocrSenderName) formData.append('ocrSenderName', data.ocrSenderName);
    if (data.ocrBank) formData.append('ocrBank', data.ocrBank);
    if (data.movementProofUrl) formData.append('movementProofUrl', data.movementProofUrl);
    if (data.movementProofPublicId) formData.append('movementProofPublicId', data.movementProofPublicId);
    if (data.movementSourceType) formData.append('movementSourceType', data.movementSourceType);
    if (data.movementRowData) formData.append('movementRowData', JSON.stringify(data.movementRowData));
    if (data.billingData) formData.append('billingData', JSON.stringify(data.billingData));
    return this.postFormData(`/condominium/payments/${paymentId}/ocr-confirm`, formData);
  }

  deleteProof(paymentId: string): Observable<AliquotPayment> {
    return this.delete(`/condominium/payments/${paymentId}/proof`);
  }

  deletePaymentRecord(recordId: string): Observable<void> {
    return this.delete(`/condominium/payment-records/${recordId}`);
  }

  deleteMoraPaymentRecord(recordId: string): Observable<void> {
    return this.delete(`/condominium/mora-payment-records/${recordId}`);
  }

  // ── Extras CRUD ──────────────────────────────────────────
  addPaymentExtra(paymentId: string, amount: number, notes: string): Observable<any> {
    return this.post(`/condominium/payments/${paymentId}/extras`, { amount, notes });
  }

  updatePaymentExtra(extraId: string, amount: number, notes: string): Observable<any> {
    return this.patch(`/condominium/extras/${extraId}`, { amount, notes });
  }

  deletePaymentExtra(extraId: string): Observable<any> {
    return this.delete(`/condominium/extras/${extraId}`);
  }

  downloadPaymentPdf(paymentId: string): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/payments/${paymentId}/pdf`, { responseType: 'blob' });
  }
  downloadPaymentRecordPdf(recordId: string): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/payment-records/${recordId}/pdf`, { responseType: 'blob' });
  }
  downloadPaymentTransactionPdf(transactionId: string): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/payment-transactions/${transactionId}/pdf`, { responseType: 'blob' });
  }
  downloadMorosidadReportPdf(): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/reports/morosidad.pdf`, { responseType: 'blob' });
  }
  downloadSolarAccountStatusExcel(): Observable<Blob> {
    return this.http.get(`${this.BASE}/condominium/reports/solar-account-status.xlsx`, { responseType: 'blob' });
  }
  sendPaymentRecordEmail(recordId: string): Observable<{
    sent: number; recordId: string; ownerEmail: string; ownerName: string; unitNumber: string;
  }> {
    return this.post(`/condominium/payment-records/${recordId}/send-email`, {});
  }

  getMorosidadReport(): Observable<CondoOwner[]> { return this.get('/condominium/reports/morosidad'); }
  searchMorosidad(filters: { search: string; page?: number; limit?: number }): Observable<{
    rows: CondoOwner[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    return this.get('/condominium/reports/morosidad', filters);
  }

  // Fondos de Reserva
  getFundSummary(): Observable<CondoFundSummary> { return this.get('/condominium/funds/summary'); }
  getFundEntries(provisionId?: string, limit = 100): Observable<CondoFundEntry[]> {
    return this.get('/condominium/fund-entries', provisionId ? { provision_id: provisionId, limit } : { limit });
  }
  createFundEntry(data: {
    provision_id: string; amount: number; entry_type: string;
    description: string; entry_date?: string; is_negative?: boolean;
  }): Observable<CondoFundEntry> { return this.post('/condominium/fund-entries', data); }

  // Catálogo de provisiones
  getProvisionCatalog(): Observable<ProvisionCatalogItem[]> { return this.get('/condominium/provision-catalog'); }
  createProvision(data: Partial<ProvisionCatalogItem> & { calcType: string }): Observable<ProvisionCatalogItem> {
    return this.post('/condominium/provision-catalog', data);
  }
  updateProvision(id: string, data: Partial<{ name: string; description: string; calcType: string; value: number; isActive: boolean; sortOrder: number }>): Observable<ProvisionCatalogItem> {
    return this.patch(`/condominium/provision-catalog/${id}`, data);
  }
  deleteProvision(id: string): Observable<void> { return this.delete(`/condominium/provision-catalog/${id}`); }

  // Libro de Ingresos y Egresos
  getBalanceReport(filters?: { year?: number; month_from?: number; month_to?: number }): Observable<BalanceReport> {
    return this.get('/condominium/reports/balance', filters);
  }
  downloadBalancePdf(filters?: { year?: number; month_from?: number; month_to?: number }): Observable<Blob> {
    const params = new URLSearchParams();
    if (filters?.year)       params.set('year',       String(filters.year));
    if (filters?.month_from) params.set('month_from', String(filters.month_from));
    if (filters?.month_to)   params.set('month_to',   String(filters.month_to));
    const qs = params.toString() ? `?${params}` : '';
    return this.http.get(`${this.BASE}/condominium/reports/balance/pdf${qs}`, { responseType: 'blob' });
  }
}
