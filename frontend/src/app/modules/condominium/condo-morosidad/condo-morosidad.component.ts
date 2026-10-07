import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { FormsModule } from '@angular/forms';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { CardModule } from 'primeng/card';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SidebarModule } from 'primeng/sidebar';
import { PaginatorModule } from 'primeng/paginator';
import { ToastModule } from 'primeng/toast';
import { MessageService } from 'primeng/api';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { BillingDataPayload, CondoConfig, CondoOwner } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';
import { BillingDataSectionComponent } from '../../../shared/components/billing-data-section/billing-data-section.component';

const MONTHS = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
type MoraSortMode = 'UNIT_ASC' | 'MORA_DESC' | 'MORA_ASC' | 'OWNER_ASC';
type MoraDebtPeriod = NonNullable<CondoOwner['debtPeriods']>[number];

@Component({
  selector: 'app-condo-morosidad',
  standalone: true,
  imports: [CommonModule, FormsModule, TableModule, TagModule, CardModule, ButtonModule,
    DialogModule, InputNumberModule, InputTextModule, SidebarModule, PaginatorModule, ToastModule, HasPermissionDirective, BillingDataSectionComponent],
  providers: [MessageService],
  templateUrl: './condo-morosidad.component.html',
  styleUrl: './condo-morosidad.component.css',
})
export class CondoMorosidadComponent implements OnInit {
  private svc = inject(CondominiumService);
  private msg = inject(MessageService);
  private sanitizer = inject(DomSanitizer);
  owners: CondoOwner[] = [];
  config: CondoConfig | null = null;
  loading = false;
  searched = false;
  searchTerm = '';
  totalRecords = 0;
  currentPage = 1;
  readonly pageSize = 20;
  showFilters = false;
  showDebtPeriods = false;
  showMoraPayment = false;
  showPaymentSuccessDialog = false;
  registeredPaymentTransactionId = '';
  downloadingNewPaymentReceipt = false;
  showProofPreview = false;
  selectedOwner: CondoOwner | null = null;
  moraPaymentAmount: number | null = null;
  moraPaymentDate = new Date().toISOString().slice(0, 10);
  moraPaymentNotes = '';
  moraPaymentFile: File | null = null;
  moraBillingData: BillingDataPayload | undefined;
  moraBillingValid = true;
  savingMoraPayment = false;
  proofPreviewUrl = '';
  proofPreviewResource: SafeResourceUrl | null = null;
  dateFrom = '';
  dateTo = '';
  minMora: number | null = null;
  maxMora: number | null = null;
  onlyWithDebtPeriods = false;
  onlyWithMoraPayments = false;
  sortMode: MoraSortMode = 'MORA_DESC';

  get filteredOwners(): CondoOwner[] {
    const from = this.dateFrom ? new Date(`${this.dateFrom}T00:00:00`) : null;
    const to = this.dateTo ? new Date(`${this.dateTo}T23:59:59`) : null;
    const filtered = this.owners.filter(owner => {
      const moraAmount = Number(owner.moraAmount || 0);
      if (this.minMora !== null && moraAmount < this.minMora) return false;
      if (this.maxMora !== null && moraAmount > this.maxMora) return false;
      if (this.onlyWithDebtPeriods && !(owner.debtPeriods?.length || 0)) return false;
      if (this.onlyWithMoraPayments && !(owner.moraPayments?.length || 0)) return false;
      if ((from || to) && !this.ownerHasDateInRange(owner, from, to)) return false;
      return true;
    });
    return [...filtered].sort((first, second) => this.compareOwners(first, second));
  }

  get totalMora() { return this.filteredOwners.reduce((s, o) => s + Number(o.moraAmount), 0); }
  get activeFilterCount(): number {
    return [
      this.searchTerm.trim(),
      this.dateFrom,
      this.dateTo,
      this.minMora !== null,
      this.maxMora !== null,
      this.onlyWithDebtPeriods,
      this.onlyWithMoraPayments,
      this.sortMode !== 'MORA_DESC',
    ].filter(Boolean).length;
  }
  get unitLabelShort() { return terminologyFromConfig(this.config).unitLabelShort; }
  unitDisplay(value?: string | number | null, short = true, owner?: CondoOwner | null) {
    return unitDisplay(value, this.config, short, owner?.unitLabelOverride);
  }
  participationLabel(value?: number | null): string {
    const participation = Number(value || 0);
    return participation > 0 ? `${participation}%` : 'NA';
  }

  ngOnInit() {
    this.load();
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

  searchMorosidad(page = 1) {
    const search = this.searchTerm.trim();
    this.loading = true;
    if (!search) {
      this.svc.getMorosidadReport().subscribe({
        next: owners => {
          this.owners = this.prepareOwners(owners);
          this.totalRecords = owners.length;
          this.currentPage = 1;
          this.searched = true;
          this.loading = false;
        },
        error: err => {
          this.owners = [];
          this.totalRecords = 0;
          this.searched = true;
          this.loading = false;
          this.msg.add({ severity: 'error', summary: 'No se pudo cargar el reporte', detail: err.error?.message || 'Intenta nuevamente.' });
        },
      });
      return;
    }
    this.svc.searchMorosidad({ search, page, limit: this.pageSize }).subscribe({
      next: response => {
        this.owners = this.prepareOwners(response.rows);
        this.totalRecords = Number(response.total || 0);
        this.currentPage = Number(response.page || page);
        this.searched = true;
        this.loading = false;
      },
      error: err => {
        this.owners = [];
        this.totalRecords = 0;
        this.searched = true;
        this.loading = false;
        this.msg.add({ severity: 'error', summary: 'No se pudo buscar', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  clearSearch() {
    this.searchTerm = '';
    this.owners = [];
    this.totalRecords = 0;
    this.currentPage = 1;
    this.searched = false;
    this.resetFilters();
  }

  onPageChange(event: { page?: number }) {
    this.searchMorosidad(Number(event.page || 0) + 1);
  }

  private prepareOwners(owners: CondoOwner[]): CondoOwner[] {
    return [...owners]
      .map(owner => ({
        ...owner,
        debtPeriods: [...(owner.debtPeriods || [])].sort((first, second) =>
          first.year - second.year || first.month - second.month,
        ),
        moraPayments: [...(owner.moraPayments || [])].sort((first, second) => {
          const firstPeriod = (first.debtYear ?? Number.MAX_SAFE_INTEGER) * 12 + (first.debtMonth ?? 12);
          const secondPeriod = (second.debtYear ?? Number.MAX_SAFE_INTEGER) * 12 + (second.debtMonth ?? 12);
          return firstPeriod - secondPeriod || String(first.paymentDate).localeCompare(String(second.paymentDate));
        }),
      }))
      .sort((first, second) => first.apartmentNumber.localeCompare(second.apartmentNumber, 'es', {
        numeric: true,
        sensitivity: 'base',
      }));
  }

  openDebtPeriods(owner: CondoOwner) {
    this.selectedOwner = owner;
    this.showDebtPeriods = true;
  }

  openMoraPayment(owner: CondoOwner) {
    this.selectedOwner = owner;
    this.moraPaymentAmount = null;
    this.moraPaymentDate = new Date().toISOString().slice(0, 10);
    this.moraPaymentNotes = '';
    this.moraPaymentFile = null;
    this.moraBillingData = undefined;
    this.moraBillingValid = true;
    this.showMoraPayment = true;
  }

  onMoraPaymentFileSelected(event: Event) {
    const input = event.target as HTMLInputElement;
    this.moraPaymentFile = input.files?.[0] || null;
  }

  saveMoraPayment() {
    if (!this.selectedOwner || !this.moraPaymentFile || !this.moraPaymentAmount || this.moraPaymentAmount <= 0) return;
    this.savingMoraPayment = true;
    this.svc.registerMoraPayment(this.selectedOwner.id, this.moraPaymentFile, {
      amount: this.moraPaymentAmount,
      paymentDate: this.moraPaymentDate,
      notes: this.moraPaymentNotes || undefined,
      billingData: this.moraBillingData,
    }).subscribe({
      next: result => {
        this.savingMoraPayment = false;
        this.showMoraPayment = false;
        this.msg.add({ severity: 'success', summary: 'Abono a mora registrado', detail: 'Comprobante guardado correctamente.' });
        this.registeredPaymentTransactionId = result?.paymentTransactionId || '';
        this.showPaymentSuccessDialog = true;
        this.searchMorosidad(this.currentPage);
      },
      error: err => {
        this.savingMoraPayment = false;
        this.msg.add({ severity: 'error', summary: 'No se registró el abono', detail: err.error?.message || 'Intenta nuevamente.' });
      },
    });
  }

  onMoraBillingDataChange(data: BillingDataPayload) {
    this.moraBillingData = data;
  }

  openProofPreview(url: string) {
    this.proofPreviewUrl = url;
    this.proofPreviewResource = this.sanitizer.bypassSecurityTrustResourceUrl(url);
    this.showProofPreview = true;
  }

  downloadNewPaymentReceipt() {
    if (!this.registeredPaymentTransactionId) return;
    this.downloadingNewPaymentReceipt = true;
    this.svc.downloadPaymentTransactionPdf(this.registeredPaymentTransactionId).subscribe({
      next: blob => {
        this.downloadBlob(blob, `comprobante-pago-${this.registeredPaymentTransactionId}.pdf`, 'application/pdf');
        this.showPaymentSuccessDialog = false;
        this.downloadingNewPaymentReceipt = false;
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el comprobante', detail: err.error?.message || 'Intenta nuevamente.' });
        this.downloadingNewPaymentReceipt = false;
      },
    });
  }

  isPdfProof(): boolean {
    return /\.pdf(?:$|[?#])/i.test(this.proofPreviewUrl) || /\/raw\/upload\//i.test(this.proofPreviewUrl);
  }

  monthName(month: number) { return MONTHS[month - 1] || ''; }

  resetFilters() {
    this.dateFrom = '';
    this.dateTo = '';
    this.minMora = null;
    this.maxMora = null;
    this.onlyWithDebtPeriods = false;
    this.onlyWithMoraPayments = false;
    this.sortMode = 'MORA_DESC';
  }

  exportExcel() {
    this.svc.getMorosidadReport().subscribe({
      next: owners => this.exportAllOwnersToExcel(this.prepareOwners(owners)),
      error: err => this.msg.add({ severity: 'error', summary: 'No se descargó el reporte', detail: err.error?.message || 'Intenta nuevamente.' }),
    });
  }

  private exportAllOwnersToExcel(rows: CondoOwner[]) {
    const header = [this.unitLabelShort, 'Propietario', 'Email', 'Participación', 'Mora acumulada', 'Deuda en períodos', 'Sin período', 'Períodos con deuda', 'Abonos a mora'];
    const summaryRows = rows.map(owner => [
      owner.apartmentNumber,
      owner.fullName,
      owner.email || '',
      this.participationLabel(owner.participationPct),
      Number(owner.moraAmount || 0).toFixed(2),
      Number(owner.debtPeriodsTotal || 0).toFixed(2),
      Number(owner.unassignedMoraAmount || 0).toFixed(2),
      String(owner.debtPeriodsCount || owner.overduePeriods || 0),
      String(owner.moraPayments?.length || 0),
    ]);
    const debtHeader = [this.unitLabelShort, 'Propietario', 'Período', 'Alícuota', 'Extras', 'Pagado', 'Estado', 'Saldo pendiente', 'Fecha de cierre'];
    const debtRows = this.filteredDebtPeriodRows(rows).map(({ owner, debt }) => [
      owner.apartmentNumber,
      owner.fullName,
      `${this.monthName(debt.month)} ${debt.year}`,
      Number(debt.aliquotAmount || 0).toFixed(2),
      Number(debt.extrasTotal || 0).toFixed(2),
      Number(debt.amountPaid || 0).toFixed(2),
      debt.status === 'PARTIAL' ? 'Pago parcial' : 'Vencido',
      Number(debt.pendingAmount || 0).toFixed(2),
      this.formatDate(debt.closedAt),
    ]);
    const html = this.buildExcelHtml(
      [header, ...summaryRows],
      [debtHeader, ...debtRows],
      'Reporte de Morosidad',
    );
    this.downloadBlob(html, `reporte-morosidad-${new Date().toISOString().slice(0, 10)}.xls`, 'application/vnd.ms-excel;charset=utf-8');
  }

  exportPdf() {
    this.svc.downloadMorosidadReportPdf().subscribe({
      next: pdf => this.downloadBlob(pdf, `reporte-morosidad-${new Date().toISOString().slice(0, 10)}.pdf`, 'application/pdf'),
      error: err => this.msg.add({ severity: 'error', summary: 'No se descargó el reporte', detail: err.error?.message || 'Intenta nuevamente.' }),
    });
  }

  private filteredDebtPeriodRows(owners: CondoOwner[]): Array<{ owner: CondoOwner; debt: MoraDebtPeriod }> {
    return owners.flatMap(owner =>
      (owner.debtPeriods || []).map(debt => ({ owner, debt })),
    );
  }

  private ownerHasDateInRange(owner: CondoOwner, from: Date | null, to: Date | null): boolean {
    const dates = [
      ...(owner.debtPeriods || []).map(period => period.closedAt),
      ...(owner.moraPayments || []).map(payment => payment.paymentDate),
    ].filter(Boolean) as string[];
    if (!dates.length) return false;
    return dates.some(value => {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return false;
      if (from && date < from) return false;
      if (to && date > to) return false;
      return true;
    });
  }

  private compareOwners(first: CondoOwner, second: CondoOwner): number {
    if (this.sortMode === 'MORA_DESC') return Number(second.moraAmount || 0) - Number(first.moraAmount || 0);
    if (this.sortMode === 'MORA_ASC') return Number(first.moraAmount || 0) - Number(second.moraAmount || 0);
    if (this.sortMode === 'OWNER_ASC') return first.fullName.localeCompare(second.fullName, 'es', { sensitivity: 'base' });
    return first.apartmentNumber.localeCompare(second.apartmentNumber, 'es', { numeric: true, sensitivity: 'base' });
  }

  private buildExcelHtml(summaryRows: string[][], debtRows: string[][], title: string): string {
    const summaryBody = this.buildExcelTableRows(summaryRows);
    const debtBody = debtRows.length > 1
      ? this.buildExcelTableRows(debtRows)
      : this.buildExcelTableRows([debtRows[0], ['Sin períodos generadores de mora para los registros filtrados.', '', '', '', '', '', '', '']]);
    return `<html><head><meta charset="UTF-8"></head><body>
      <h3>${this.escapeHtml(title)}</h3>
      <h4>Resumen por propietario</h4>
      <table border="1">${summaryBody}</table>
      <h4>Períodos que generaron mora</h4>
      <table border="1">${debtBody}</table>
    </body></html>`;
  }

  private buildExcelTableRows(rows: string[][]): string {
    return rows.map((row, index) => `<tr>${row.map(cell => {
      const tag = index === 0 ? 'th' : 'td';
      return `<${tag}>${this.escapeHtml(cell)}</${tag}>`;
    }).join('')}</tr>`).join('');
  }

  private buildPdfDocument(
    title: string,
    subtitle: string,
    sections: Array<{ title: string; headers: string[]; rows: string[][]; widths: number[] }>,
  ): Uint8Array {
    const pageWidth = 842;
    const pageHeight = 595;
    const margin = 32;
    const pages: string[] = [];
    let commands: string[] = [];
    let y = pageHeight - margin;

    const newPage = () => {
      if (commands.length) pages.push(commands.join('\n'));
      commands = [];
      y = pageHeight - margin;
    };
    const ensureSpace = (height: number) => {
      if (y - height < margin) newPage();
    };
    const addText = (text: string, x: number, size = 9) => {
      commands.push(`BT /F1 ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm ${this.pdfText(text)} Tj ET`);
    };
    const addLine = () => {
      commands.push(`${margin} ${y.toFixed(2)} m ${pageWidth - margin} ${y.toFixed(2)} l S`);
    };

    addText(title, margin, 18);
    y -= 18;
    addText(subtitle, margin, 9);
    y -= 20;

    for (const section of sections) {
      ensureSpace(54);
      addText(section.title, margin, 13);
      y -= 14;
      addLine();
      y -= 14;
      this.addPdfRow(commands, y, margin, section.headers, section.widths, true);
      y -= 18;
      addLine();
      y -= 8;
      for (const row of section.rows) {
        const height = this.pdfRowHeight(row, section.widths);
        ensureSpace(height + 8);
        this.addPdfRow(commands, y, margin, row, section.widths, false);
        y -= height;
      }
      y -= 14;
    }

    pages.push(commands.join('\n'));
    return this.writePdf(pages, pageWidth, pageHeight);
  }

  private addPdfRow(commands: string[], y: number, xStart: number, row: string[], widths: number[], header: boolean) {
    let x = xStart;
    const fontSize = header ? 8.5 : 8;
    row.forEach((cell, index) => {
      const lines = this.wrapPdfCell(cell, widths[index]).slice(0, 3);
      lines.forEach((line, lineIndex) => {
        commands.push(`BT /F1 ${fontSize} Tf 1 0 0 1 ${x.toFixed(2)} ${(y - lineIndex * 10).toFixed(2)} Tm ${this.pdfText(line)} Tj ET`);
      });
      x += widths[index];
    });
  }

  private pdfRowHeight(row: string[], widths: number[]): number {
    const lineCount = Math.max(1, ...row.map((cell, index) => this.wrapPdfCell(cell, widths[index]).slice(0, 3).length));
    return lineCount * 10 + 6;
  }

  private wrapPdfCell(value: string, width: number): string[] {
    const maxChars = Math.max(6, Math.floor(width / 4.4));
    const words = String(value || '—').split(/\s+/);
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (`${current} ${word}`.length <= maxChars) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    return lines.length ? lines : ['—'];
  }

  private pdfText(value: string): string {
    const text = String(value || '—');
    let hex = 'FEFF';
    for (let index = 0; index < text.length; index++) {
      hex += text.charCodeAt(index).toString(16).padStart(4, '0').toUpperCase();
    }
    return `<${hex}>`;
  }

  private writePdf(pageStreams: string[], pageWidth: number, pageHeight: number): Uint8Array {
    const objects: string[] = [];
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
    const pageRefs: string[] = [];
    let objectNumber = 4;
    for (const stream of pageStreams) {
      const pageObject = objectNumber++;
      const contentObject = objectNumber++;
      pageRefs.push(`${pageObject} 0 R`);
      objects[pageObject] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`;
      objects[contentObject] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    }
    objects[2] = `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageRefs.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let index = 1; index < objects.length; index++) {
      offsets[index] = pdf.length;
      pdf += `${index} 0 obj\n${objects[index]}\nendobj\n`;
    }
    const xrefOffset = pdf.length;
    pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
    for (let index = 1; index < objects.length; index++) {
      pdf += `${String(offsets[index]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
    return new TextEncoder().encode(pdf);
  }

  private formatDate(value?: string | null): string {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleDateString('es-EC');
  }

  private downloadBlob(content: BlobPart, filename: string, type: string) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
}
