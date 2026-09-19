import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TableModule } from 'primeng/table';
import { CardModule } from 'primeng/card';
import { ButtonModule } from 'primeng/button';
import { DropdownModule } from 'primeng/dropdown';
import { InputNumberModule } from 'primeng/inputnumber';
import { ToastModule } from 'primeng/toast';
import { TooltipModule } from 'primeng/tooltip';
import { TagModule } from 'primeng/tag';
import { MessageService } from 'primeng/api';
import { forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { BalanceReport, BalancePeriodRow, CondoConfig, CondoOwner } from '../../../shared/models/models';
import { terminologyFromConfig, unitDisplay } from '../../../shared/models/condo-terminology';
import { HasPermissionDirective } from '../../../shared/directives/has-permission.directive';

type ReportType = 'BALANCE' | 'SOLAR_ACCOUNT_STATUS';

@Component({
  selector: 'app-condo-reports',
  standalone: true,
  imports: [
    CommonModule, FormsModule, TableModule, CardModule, ButtonModule,
    DropdownModule, InputNumberModule, ToastModule, TooltipModule,
    TagModule, HasPermissionDirective,
  ],
  providers: [MessageService],
  templateUrl: './condo-reports.component.html',
  styleUrl: './condo-reports.component.css',
})
export class CondoReportsComponent implements OnInit {
  private svc = inject(CondominiumService);
  private msg = inject(MessageService);

  report: BalanceReport | null = null;
  morosos: CondoOwner[] = [];
  config: CondoConfig | null = null;
  loading        = false;
  downloadingPdf = false;
  downloadingSolarAccountStatus = false;
  consultedReport: ReportType | null = null;
  selectedReport: ReportType | null = null;

  reportOptions: { label: string; value: ReportType }[] = [
    { label: 'Informe financiero', value: 'BALANCE' },
    { label: 'Estado de cuenta de solares', value: 'SOLAR_ACCOUNT_STATUS' },
  ];

  yearOptions: { label: string; value: number }[] = [];
  filterYear     = new Date().getFullYear();
  filterMonthFrom: number | null = null;
  filterMonthTo:   number | null = null;

  monthOptions = [
    { label: 'Enero',      value: 1  },
    { label: 'Febrero',    value: 2  },
    { label: 'Marzo',      value: 3  },
    { label: 'Abril',      value: 4  },
    { label: 'Mayo',       value: 5  },
    { label: 'Junio',      value: 6  },
    { label: 'Julio',      value: 7  },
    { label: 'Agosto',     value: 8  },
    { label: 'Septiembre', value: 9  },
    { label: 'Octubre',    value: 10 },
    { label: 'Noviembre',  value: 11 },
    { label: 'Diciembre',  value: 12 },
  ];

  expandedRows: Record<string, boolean> = {};

  ngOnInit() {
    const cur = new Date().getFullYear();
    this.yearOptions = Array.from({ length: 5 }, (_, i) => ({ label: String(cur - i), value: cur - i }));
    this.svc.getConfig().subscribe({ next: config => this.config = config });
  }

  loadReport() {
    if (!this.selectedReport) {
      this.msg.add({ severity: 'warn', summary: 'Selecciona el reporte que deseas consultar' });
      return;
    }
    this.report = null;
    this.morosos = [];
    this.consultedReport = null;
    if (this.selectedReport === 'SOLAR_ACCOUNT_STATUS') {
      this.consultedReport = 'SOLAR_ACCOUNT_STATUS';
      return;
    }

    this.loading = true;
    const filters: Record<string, any> = { year: this.filterYear };
    if (this.filterMonthFrom) filters['month_from'] = this.filterMonthFrom;
    if (this.filterMonthTo)   filters['month_to']   = this.filterMonthTo;

    forkJoin({
      report: this.svc.getBalanceReport(filters),
      morosos: this.svc.getMorosidadReport().pipe(catchError(() => of([] as CondoOwner[]))),
    }).subscribe({
      next:  ({ report, morosos }) => {
        this.report = report;
        this.morosos = morosos;
        this.consultedReport = 'BALANCE';
        this.loading = false;
      },
      error: ()  => {
        this.msg.add({ severity: 'error', summary: 'Error al cargar reporte financiero' });
        this.loading = false;
      },
    });
  }

  onReportTypeChange() {
    this.report = null;
    this.morosos = [];
    this.consultedReport = null;
  }

  get moduleLabel(): string { return terminologyFromConfig(this.config).moduleLabel; }
  unitDisplay(value?: string | number | null, short = true): string { return unitDisplay(value, this.config, short); }

  downloadPdf() {
    this.downloadingPdf = true;
    const filters: Record<string, any> = { year: this.filterYear };
    if (this.filterMonthFrom) filters['month_from'] = this.filterMonthFrom;
    if (this.filterMonthTo)   filters['month_to']   = this.filterMonthTo;

    this.svc.downloadBalancePdf(filters).subscribe({
      next: (blob) => {
        const url = URL.createObjectURL(blob);
        const a   = document.createElement('a');
        a.href    = url;
        a.download = `balance_${this.filterYear}.pdf`;
        a.click();
        URL.revokeObjectURL(url);
        this.downloadingPdf = false;
      },
      error: () => {
        this.msg.add({ severity: 'error', summary: 'Error al generar PDF' });
        this.downloadingPdf = false;
      },
    });
  }

  downloadSolarAccountStatusExcel() {
    this.downloadingSolarAccountStatus = true;
    this.svc.downloadSolarAccountStatusExcel().subscribe({
      next: blob => {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `estado-cuenta-solares-${new Date().toISOString().slice(0, 10)}.xlsx`;
        a.click();
        URL.revokeObjectURL(url);
        this.downloadingSolarAccountStatus = false;
      },
      error: err => {
        this.msg.add({ severity: 'error', summary: 'No se descargó el reporte', detail: err.error?.message || 'Intenta nuevamente.' });
        this.downloadingSolarAccountStatus = false;
      },
    });
  }

  toggleRow(row: BalancePeriodRow) {
    const key = row.period.id;
    this.expandedRows = this.expandedRows[key] ? {} : { [key]: true };
  }

  isExpanded(row: BalancePeriodRow): boolean {
    return !!this.expandedRows[row.period.id];
  }

  monthLabel(m: number): string {
    return this.monthOptions[m - 1]?.label ?? String(m);
  }

  pctCollected(row: BalancePeriodRow): number {
    if (!row.ingresos.total_billed || row.ingresos.total_billed === 0) return 0;
    return Math.round((row.ingresos.total_collected / row.ingresos.total_billed) * 100);
  }

  get selectedPendingTotal(): number {
    return this.report?.rows.reduce((sum, row) => sum + this.periodReceivable(row), 0) ?? 0;
  }

  get totalMora(): number {
    return this.morosos.reduce((sum, owner) => sum + this.toNumber(owner.moraAmount), 0);
  }

  get delinquentOwnersCount(): number {
    return this.morosos.length;
  }

  get totalDebtPeriods(): number {
    return this.morosos.reduce((sum, owner) => sum + (owner.debtPeriods?.length || 0), 0);
  }

  get collectionRate(): number {
    const totalBilled = this.report?.summary.total_billed || 0;
    if (totalBilled <= 0) return 0;
    return Math.round(((this.report?.summary.total_collected || 0) / totalBilled) * 100);
  }

  get expenseCoverageRate(): number {
    const collected = this.report?.summary.total_collected || 0;
    if (collected <= 0) return 0;
    return Math.round((this.totalOperatingExpenses / collected) * 100);
  }

  get totalOperatingExpenses(): number {
    return this.report?.summary.total_operating_expenses ?? this.report?.summary.total_expenses ?? 0;
  }

  get totalAdministrativeExpenses(): number {
    return this.report?.summary.total_admin_expenses || 0;
  }

  get totalExpectedProvisionedSavings(): number {
    return this.report?.summary.total_provisions || 0;
  }

  get totalActualProvisionedSavings(): number {
    return this.report?.rows.reduce((sum, row) => sum + this.periodActualProvisionedSavings(row), 0) ?? 0;
  }

  get totalProvisionSavingsPending(): number {
    return this.round2(Math.max(0, this.totalExpectedProvisionedSavings - this.totalActualProvisionedSavings));
  }

  get operatingNetResult(): number {
    if (!this.report) return 0;
    return this.round2(this.report.summary.total_collected - this.totalOperatingExpenses);
  }

  get sortedMorosos(): CondoOwner[] {
    return [...this.morosos]
      .sort((a, b) => this.toNumber(b.moraAmount) - this.toNumber(a.moraAmount));
  }

  periodReceivable(row: BalancePeriodRow): number {
    return this.round2(Math.max(0, row.ingresos.total_billed - row.ingresos.total_collected));
  }

  periodCashResult(row: BalancePeriodRow): number {
    return this.round2(row.ingresos.total_collected - this.periodOperatingExpenses(row));
  }

  periodOperatingExpenses(row: BalancePeriodRow): number {
    return this.round2(row.egresos.total_operating_expenses ?? row.egresos.total_expenses);
  }

  periodActualProvisionedSavings(row: BalancePeriodRow): number {
    const expected = this.toNumber(row.egresos.total_provisions);
    if (expected <= 0) return 0;
    const availableAfterExpenses = Math.max(0, this.toNumber(row.ingresos.total_collected) - this.periodOperatingExpenses(row));
    return this.round2(Math.min(expected, availableAfterExpenses));
  }

  periodProvisionSavingsPending(row: BalancePeriodRow): number {
    return this.round2(Math.max(0, this.toNumber(row.egresos.total_provisions) - this.periodActualProvisionedSavings(row)));
  }

  periodOperatingCumulative(row: BalancePeriodRow): number {
    if (!this.report) return 0;
    let cumulative = 0;
    for (const item of this.report.rows) {
      cumulative = this.round2(cumulative + this.periodCashResult(item));
      if (item.period.id === row.period.id) return cumulative;
    }
    return cumulative;
  }

  sign(n: number): string { return n >= 0 ? '+' : ''; }

  private round2(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private toNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}
