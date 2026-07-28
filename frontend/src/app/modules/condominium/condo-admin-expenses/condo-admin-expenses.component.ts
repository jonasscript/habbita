import { CommonModule } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ButtonModule } from 'primeng/button';
import { ConfirmDialogModule } from 'primeng/confirmdialog';
import { DialogModule } from 'primeng/dialog';
import { DropdownModule } from 'primeng/dropdown';
import { InputTextModule } from 'primeng/inputtext';
import { InputTextareaModule } from 'primeng/inputtextarea';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { ConfirmationService, MessageService } from 'primeng/api';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';
import {
  CondoAdminExpense,
  CondoAdminExpenseCategory,
  CondoAdminExpenseListResponse,
  CondoAdminExpenseType,
  CondoAdminPaymentMethod,
} from '../../../shared/models/models';

type Severity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

interface SriInvoiceDetail {
  description: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

interface SriInvoiceExtraction {
  authorizationNumber?: string;
  accessKey?: string;
  invoiceNumber?: string;
  vendor?: string;
  vendorRuc?: string;
  issueDate?: string;
  total?: number;
  paymentMethod?: CondoAdminPaymentMethod;
  details: SriInvoiceDetail[];
}

interface BulkInvoiceItem {
  id: string;
  file: File;
  invoice: SriInvoiceExtraction | null;
  status: 'ready' | 'error' | 'saving' | 'saved';
  error?: string;
}

const TYPE_LABELS: Record<CondoAdminExpenseType, string> = {
  ADMINISTRATIVE: 'Administrativo',
  BUILDING_SERVICE: 'Servicio del edificio',
  MAINTENANCE: 'Mantenimiento eventual',
  OTHER: 'Otro',
};

const CATEGORY_LABELS: Record<CondoAdminExpenseCategory, string> = {
  MAINTENANCE: 'Mantenimiento',
  SECURITY: 'Seguridad',
  CLEANING: 'Limpieza',
  UTILITIES: 'Servicios',
  ADMINISTRATION: 'Administración',
  REPAIR: 'Reparación',
  SUPPLIES: 'Suministros',
  OTHER: 'Otros',
};

const PAYMENT_LABELS: Record<CondoAdminPaymentMethod, string> = {
  CASH: 'Efectivo',
  TRANSFER: 'Transferencia',
  CARD: 'Tarjeta',
  CHECK: 'Cheque',
  OTHER: 'Otro',
};

@Component({
  selector: 'app-condo-admin-expenses',
  standalone: true,
  imports: [
    CommonModule, FormsModule, ReactiveFormsModule, ButtonModule, ConfirmDialogModule,
    DialogModule, DropdownModule, InputTextModule, InputTextareaModule,
    TableModule, TagModule, ToastModule, TooltipModule, HasPermissionDirective,
  ],
  providers: [MessageService, ConfirmationService],
  templateUrl: './condo-admin-expenses.component.html',
  styleUrl: './condo-admin-expenses.component.css',
})
export class CondoAdminExpensesComponent implements OnInit {
  private svc = inject(CondominiumService);
  private fb = inject(FormBuilder);
  private msg = inject(MessageService);
  private confirm = inject(ConfirmationService);
  private sanitizer = inject(DomSanitizer);

  data: CondoAdminExpenseListResponse = { items: [], total: 0 };
  loading = false;
  saving = false;
  savingBulk = false;
  parsingBulk = false;
  showWizard = false;
  showBulkUpload = false;
  showReceiptPreview = false;
  currentStep = 0;
  selectedReceipt: File | null = null;
  parsingReceipt = false;
  extractedInvoice: SriInvoiceExtraction | null = null;
  bulkInvoices: BulkInvoiceItem[] = [];
  receiptPreviewItem: CondoAdminExpense | null = null;
  receiptPreviewUrl: SafeResourceUrl | null = null;
  editing: CondoAdminExpense | null = null;
  filterDateFrom = '';
  filterDateTo = '';

  typeOptions = Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label }));
  categoryOptions = Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }));
  paymentOptions = Object.entries(PAYMENT_LABELS).map(([value, label]) => ({ value, label }));

  form = this.fb.group({
    expenseDate: [new Date().toISOString().slice(0, 10), Validators.required],
    expenseType: ['ADMINISTRATIVE' as CondoAdminExpenseType, Validators.required],
    category: ['ADMINISTRATION' as CondoAdminExpenseCategory, Validators.required],
    vendor: ['', [Validators.required, Validators.minLength(2)]],
    description: ['', [Validators.required, Validators.minLength(3)]],
    amount: [null as number | null, [Validators.required, Validators.min(0.01)]],
    paymentMethod: ['TRANSFER' as CondoAdminPaymentMethod, Validators.required],
    notes: [''],
  });

  ngOnInit() {
    this.load();
  }

  load() {
    this.loading = true;
    this.svc.getAdminExpenses({
      date_from: this.filterDateFrom || undefined,
      date_to: this.filterDateTo || undefined,
      limit: 200,
    }).subscribe({
      next: (data) => { this.data = data; this.loading = false; },
      error: () => {
        this.loading = false;
        this.msg.add({ severity: 'error', summary: 'No se pudieron cargar los gastos' });
      },
    });
  }

  nextStep() {
    if (this.currentStep === 0 && this.stepOneInvalid) return;
    if (this.currentStep === 1 && this.stepTwoInvalid) return;
    this.currentStep = Math.min(2, this.currentStep + 1);
  }

  prevStep() {
    this.currentStep = Math.max(0, this.currentStep - 1);
  }

  startNew() {
    this.resetForm();
    this.showWizard = true;
  }

  startBulkUpload() {
    this.bulkInvoices = [];
    this.showBulkUpload = true;
  }

  private resetForm() {
    this.editing = null;
    this.currentStep = 0;
    this.selectedReceipt = null;
    this.extractedInvoice = null;
    this.parsingReceipt = false;
    this.form.reset({
      expenseDate: new Date().toISOString().slice(0, 10),
      expenseType: 'ADMINISTRATIVE',
      category: 'ADMINISTRATION',
      vendor: '',
      description: '',
      amount: null,
      paymentMethod: 'TRANSFER',
      notes: '',
    });
  }

  edit(item: CondoAdminExpense) {
    this.editing = item;
    this.currentStep = 0;
    this.selectedReceipt = null;
    this.extractedInvoice = null;
    this.parsingReceipt = false;
    this.showWizard = true;
    this.form.patchValue({
      expenseDate: String(item.expenseDate).slice(0, 10),
      expenseType: item.expenseType,
      category: item.category,
      vendor: item.vendor,
      description: item.description,
      amount: item.amount,
      paymentMethod: item.paymentMethod,
      notes: item.notes || '',
    });
  }

  async onReceiptSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] || null;
    this.selectedReceipt = file;
    this.extractedInvoice = null;
    if (!file) return;

    if (!this.isXmlFile(file)) {
      if (this.isPdfFile(file)) {
        this.msg.add({ severity: 'info', summary: 'Factura adjunta', detail: 'Para autollenar los detalles, adjunta el XML autorizado del SRI.' });
      }
      return;
    }

    this.parsingReceipt = true;
    try {
      const xml = await file.text();
      const invoice = this.extractSriInvoice(xml);
      this.applyExtractedInvoice(invoice);
      this.extractedInvoice = invoice;
      this.msg.add({ severity: 'success', summary: 'Factura XML leída', detail: 'Se completaron los datos detectados del comprobante.' });
    } catch (err) {
      this.extractedInvoice = null;
      this.msg.add({
        severity: 'warn',
        summary: 'No se pudo leer el XML',
        detail: err instanceof Error ? err.message : 'Verifica que sea una factura autorizada del SRI.',
      });
    } finally {
      this.parsingReceipt = false;
    }
  }

  async onBulkReceiptsSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files || []);
    input.value = '';
    if (!files.length) return;

    this.parsingBulk = true;
    const items: BulkInvoiceItem[] = [];
    for (const file of files) {
      const item: BulkInvoiceItem = {
        id: `${file.name}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
        file,
        invoice: null,
        status: 'ready',
      };

      if (!this.isXmlFile(file)) {
        item.status = 'error';
        item.error = this.isPdfFile(file)
          ? 'El PDF se agregó a la lista, pero para registrar en lote se necesita el XML autorizado.'
          : 'Archivo no válido para lectura automática. Selecciona XML de factura SRI.';
        items.push(item);
        continue;
      }

      try {
        item.invoice = this.extractSriInvoice(await file.text());
        if (!this.invoiceReady(item.invoice)) {
          item.status = 'error';
          item.error = 'El XML no tiene proveedor, fecha, monto o detalle suficiente para crear el gasto.';
        }
      } catch (err) {
        item.status = 'error';
        item.error = err instanceof Error ? err.message : 'No se pudo leer la factura XML.';
      }
      items.push(item);
    }
    this.bulkInvoices = [...this.bulkInvoices, ...items];
    this.parsingBulk = false;
  }

  removeBulkInvoice(item: BulkInvoiceItem) {
    if (this.savingBulk) return;
    this.bulkInvoices = this.bulkInvoices.filter(invoice => invoice.id !== item.id);
  }

  clearBulkInvoices() {
    if (this.savingBulk) return;
    this.bulkInvoices = [];
  }

  async saveBulkInvoices() {
    const readyItems = this.bulkInvoices.filter(item => item.status === 'ready' && item.invoice);
    if (!readyItems.length) {
      this.msg.add({ severity: 'warn', summary: 'Sin facturas listas', detail: 'Selecciona XML válidos para registrar en lote.' });
      return;
    }

    this.savingBulk = true;
    let saved = 0;
    for (const item of readyItems) {
      item.status = 'saving';
      try {
        await firstValueFrom(this.svc.createAdminExpense(this.payloadFromInvoice(item.invoice as SriInvoiceExtraction), item.file));
        item.status = 'saved';
        saved += 1;
      } catch (err: any) {
        item.status = 'error';
        item.error = err.error?.message || 'No se pudo guardar esta factura.';
      }
    }
    this.savingBulk = false;

    if (saved > 0) {
      this.msg.add({ severity: 'success', summary: 'Facturas registradas', detail: `${saved} gasto(s) creado(s) correctamente.` });
      this.load();
    }
    if (this.bulkInvoices.every(item => item.status === 'saved')) {
      this.showBulkUpload = false;
      this.bulkInvoices = [];
    }
  }

  save() {
    if (this.form.invalid || (!this.editing && !this.selectedReceipt)) {
      this.form.markAllAsTouched();
      if (!this.selectedReceipt && !this.editing) {
        this.msg.add({ severity: 'warn', summary: 'Recibo obligatorio', detail: 'Adjunta el recibo de compra para continuar.' });
      }
      return;
    }

    this.saving = true;
    const value = this.form.getRawValue();
    const payload = {
      expenseDate: value.expenseDate || new Date().toISOString().slice(0, 10),
      expenseType: value.expenseType || 'ADMINISTRATIVE',
      category: value.category || 'ADMINISTRATION',
      vendor: value.vendor || '',
      description: value.description || '',
      amount: Number(value.amount || 0),
      paymentMethod: value.paymentMethod || 'TRANSFER',
      notes: value.notes || undefined,
    };
    const request = this.editing
      ? this.svc.updateAdminExpense(this.editing.id, payload, this.selectedReceipt)
      : this.svc.createAdminExpense(payload, this.selectedReceipt as File);

    request.subscribe({
      next: () => {
        this.msg.add({ severity: 'success', summary: this.editing ? 'Gasto actualizado' : 'Gasto registrado' });
        this.saving = false;
        this.showWizard = false;
        this.resetForm();
        this.load();
      },
      error: (err) => {
        this.saving = false;
        this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message || 'No se pudo guardar el gasto.' });
      },
    });
  }

  confirmDelete(item: CondoAdminExpense) {
    this.confirm.confirm({
      header: 'Eliminar gasto',
      message: `¿Eliminar el gasto de ${this.currency(item.amount)} registrado a ${item.vendor}?`,
      icon: 'pi pi-trash',
      acceptLabel: 'Eliminar',
      rejectLabel: 'Cancelar',
      acceptButtonStyleClass: 'p-button-danger',
      accept: () => {
        this.svc.deleteAdminExpense(item.id).subscribe({
          next: () => { this.msg.add({ severity: 'success', summary: 'Gasto eliminado' }); this.load(); },
          error: (err) => this.msg.add({ severity: 'error', summary: 'Error', detail: err.error?.message }),
        });
      },
    });
  }

  applyFilters() {
    this.load();
  }

  clearFilters() {
    this.filterDateFrom = '';
    this.filterDateTo = '';
    this.load();
  }

  openReceiptPreview(item: CondoAdminExpense) {
    this.receiptPreviewItem = item;
    this.receiptPreviewUrl = this.sanitizer.bypassSecurityTrustResourceUrl(item.receiptUrl);
    this.showReceiptPreview = true;
  }

  closeReceiptPreview() {
    this.showReceiptPreview = false;
    this.receiptPreviewItem = null;
    this.receiptPreviewUrl = null;
  }

  isReceiptImage(item: CondoAdminExpense | null): boolean {
    return /\.(jpe?g|png|webp|gif)($|\?)/i.test(item?.receiptUrl || '');
  }

  isReceiptXml(item: CondoAdminExpense | null): boolean {
    return /\.xml($|\?)/i.test(item?.receiptUrl || '');
  }

  get stepOneInvalid(): boolean {
    return !!(this.form.controls.expenseDate.invalid || this.form.controls.expenseType.invalid || this.form.controls.category.invalid);
  }

  get stepTwoInvalid(): boolean {
    return !!(this.form.controls.vendor.invalid || this.form.controls.description.invalid || this.form.controls.amount.invalid || this.form.controls.paymentMethod.invalid);
  }

  get monthTotal(): number {
    const now = new Date();
    return this.data.items
      .filter(item => {
        const date = new Date(`${String(item.expenseDate).slice(0, 10)}T12:00:00`);
        return date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth();
      })
      .reduce((sum, item) => sum + Number(item.amount || 0), 0);
  }

  get eventualTotal(): number {
    return this.data.items
      .filter(item => item.expenseType === 'BUILDING_SERVICE' || item.expenseType === 'MAINTENANCE')
      .reduce((sum, item) => sum + Number(item.amount || 0), 0);
  }

  get canSave(): boolean {
    return this.form.valid && (!!this.selectedReceipt || !!this.editing);
  }

  get bulkReadyCount(): number {
    return this.bulkInvoices.filter(item => item.status === 'ready' && item.invoice).length;
  }

  get bulkTotal(): number {
    return this.bulkInvoices
      .filter(item => item.status !== 'error')
      .reduce((sum, item) => sum + Number(item.invoice?.total || 0), 0);
  }

  typeLabel(type: CondoAdminExpenseType): string { return TYPE_LABELS[type] || type; }
  categoryLabel(category: CondoAdminExpenseCategory): string { return CATEGORY_LABELS[category] || category; }
  paymentLabel(method: CondoAdminPaymentMethod): string { return PAYMENT_LABELS[method] || method; }
  typeSeverity(type: CondoAdminExpenseType): Severity {
    return type === 'ADMINISTRATIVE' ? 'info' : type === 'BUILDING_SERVICE' ? 'warning' : type === 'MAINTENANCE' ? 'success' : 'secondary';
  }
  currency(value: number): string {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(Number(value || 0));
  }

  private isXmlFile(file: File): boolean {
    return file.type === 'application/xml' || file.type === 'text/xml' || /\.xml$/i.test(file.name);
  }

  private isPdfFile(file: File): boolean {
    return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  }

  private extractSriInvoice(xml: string): SriInvoiceExtraction {
    const outerDoc = this.parseXml(xml);
    const comprobanteXml = this.getText(outerDoc, 'comprobante');
    const invoiceDoc = comprobanteXml?.includes('<factura')
      ? this.parseXml(comprobanteXml)
      : outerDoc;

    if (!invoiceDoc.getElementsByTagName('factura').length && invoiceDoc.documentElement.localName !== 'factura') {
      throw new Error('El XML no contiene una factura SRI válida.');
    }

    const estab = this.getText(invoiceDoc, 'estab');
    const ptoEmi = this.getText(invoiceDoc, 'ptoEmi');
    const secuencial = this.getText(invoiceDoc, 'secuencial');
    const details = Array.from(invoiceDoc.getElementsByTagName('detalle')).map(detail => ({
      description: this.getText(detail, 'descripcion') || 'Detalle sin descripción',
      quantity: this.toNumber(this.getText(detail, 'cantidad')),
      unitPrice: this.toNumber(this.getText(detail, 'precioUnitario')),
      total: this.toNumber(this.getText(detail, 'precioTotalSinImpuesto')),
    }));

    return {
      authorizationNumber: this.getText(outerDoc, 'numeroAutorizacion') || this.getText(invoiceDoc, 'claveAcceso'),
      accessKey: this.getText(invoiceDoc, 'claveAcceso'),
      invoiceNumber: [estab, ptoEmi, secuencial].filter(Boolean).join('-') || undefined,
      vendor: this.getText(invoiceDoc, 'razonSocial') || this.getText(invoiceDoc, 'nombreComercial'),
      vendorRuc: this.getText(invoiceDoc, 'ruc'),
      issueDate: this.toIsoDate(this.getText(invoiceDoc, 'fechaEmision')),
      total: this.toNumber(this.getText(invoiceDoc, 'importeTotal') || this.getText(invoiceDoc, 'totalSinImpuestos')),
      paymentMethod: this.mapSriPaymentMethod(this.getText(invoiceDoc, 'formaPago')),
      details,
    };
  }

  private applyExtractedInvoice(invoice: SriInvoiceExtraction) {
    const description = this.invoiceDescription(invoice);
    this.form.patchValue({
      expenseDate: invoice.issueDate || this.form.controls.expenseDate.value,
      vendor: invoice.vendor || this.form.controls.vendor.value || '',
      description: description || this.form.controls.description.value || '',
      amount: invoice.total || this.form.controls.amount.value,
      paymentMethod: invoice.paymentMethod || this.form.controls.paymentMethod.value || 'TRANSFER',
    });

    if (!this.form.controls.notes.value) {
      this.form.patchValue({ notes: this.invoiceNotes(invoice) });
    }
  }

  private payloadFromInvoice(invoice: SriInvoiceExtraction) {
    return {
      expenseDate: invoice.issueDate || new Date().toISOString().slice(0, 10),
      expenseType: 'ADMINISTRATIVE' as CondoAdminExpenseType,
      category: 'ADMINISTRATION' as CondoAdminExpenseCategory,
      vendor: invoice.vendor || 'Proveedor SRI',
      description: this.invoiceDescription(invoice) || 'Factura SRI',
      amount: Number(invoice.total || 0),
      paymentMethod: invoice.paymentMethod || 'TRANSFER' as CondoAdminPaymentMethod,
      notes: this.invoiceNotes(invoice) || undefined,
    };
  }

  private invoiceReady(invoice: SriInvoiceExtraction): boolean {
    return !!invoice.vendor && !!invoice.issueDate && Number(invoice.total || 0) > 0 &&
      this.invoiceDescription(invoice).length >= 3;
  }

  private parseXml(xml: string): XMLDocument {
    const doc = new DOMParser().parseFromString(xml.trim(), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) {
      throw new Error('El XML está mal formado o no corresponde a una factura autorizada.');
    }
    return doc;
  }

  private getText(root: Document | Element, tagName: string): string {
    return root.getElementsByTagName(tagName)[0]?.textContent?.trim() || '';
  }

  private toNumber(value?: string | null): number {
    const numeric = Number(String(value || '0').replace(',', '.'));
    return Number.isFinite(numeric) ? numeric : 0;
  }

  private toIsoDate(value: string): string {
    const match = value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!match) return value;
    return `${match[3]}-${match[2]}-${match[1]}`;
  }

  invoiceDescription(invoice: SriInvoiceExtraction): string {
    if (!invoice.details.length) return invoice.invoiceNumber ? `Factura SRI ${invoice.invoiceNumber}` : '';
    return invoice.details
      .map(detail => detail.quantity > 1
        ? `${detail.description} (${detail.quantity} x ${this.currency(detail.unitPrice)})`
        : detail.description)
      .join('; ');
  }

  private invoiceNotes(invoice: SriInvoiceExtraction): string {
    return [
      invoice.invoiceNumber ? `Factura SRI: ${invoice.invoiceNumber}` : '',
      invoice.authorizationNumber ? `Autorización: ${invoice.authorizationNumber}` : '',
      invoice.vendorRuc ? `RUC proveedor: ${invoice.vendorRuc}` : '',
    ].filter(Boolean).join('\n');
  }

  private mapSriPaymentMethod(code: string): CondoAdminPaymentMethod {
    if (code === '01') return 'CASH';
    if (code === '16' || code === '19') return 'CARD';
    if (code === '20') return 'TRANSFER';
    return 'OTHER';
  }
}
