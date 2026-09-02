import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { CardModule } from 'primeng/card';
import { TagModule } from 'primeng/tag';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { ChartModule } from 'primeng/chart';
import { forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { CondominiumService } from '../../../shared/models/condominium.service';
import { CondoAdminExpenseSummary, CondoConfig, CondoExpensePeriod, CondoOwner } from '../../../shared/models/models';
import { terminologyFromConfig } from '../../../shared/models/condo-terminology';

type TagSeverity = 'success' | 'info' | 'secondary' | 'contrast' | 'warning' | 'danger' | undefined;

interface DashboardShortcut {
  label: string;
  hint: string;
  icon: string;
  route: string;
}

interface DashboardTrendPoint {
  key: string;
  label: string;
  amount: number;
  changePct: number | null;
}

const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
                'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

@Component({
  selector: 'app-condo-dashboard',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, CardModule, TagModule, ChartModule],
  templateUrl: './condo-dashboard.component.html',
  styleUrl: './condo-dashboard.component.css',
})
export class CondoDashboardComponent implements OnInit {
  private svc = inject(CondominiumService);

  loading = false;
  hasError = false;

  owners: CondoOwner[] = [];
  morosos: CondoOwner[] = [];
  periods: CondoExpensePeriod[] = [];
  config: CondoConfig | null = null;
  adminExpenseSummary: CondoAdminExpenseSummary | null = null;
  trendMonths = 12;
  readonly trendMonthOptions = [4, 6, 8, 12];
  readonly shortcuts: DashboardShortcut[] = [
    {
      label: 'Historial de residentes',
      hint: 'Estado de cuenta, pagos y reporte de alícuotas por propietario',
      icon: 'pi pi-history',
      route: '/condominium/resident-history',
    },
    {
      label: 'Cartera vencida',
      hint: 'Revisar saldos pendientes y abonos a mora',
      icon: 'pi pi-exclamation-triangle',
      route: '/condominium/morosidad',
    },
    {
      label: 'Períodos de cobro',
      hint: 'Abrir, generar y controlar alícuotas mensuales',
      icon: 'pi pi-calendar-clock',
      route: '/condominium/periods',
    },
  ];

  ngOnInit() {
    this.loadDashboard();
  }

  loadDashboard() {
    this.loading = true;
    this.hasError = false;

    forkJoin({
      owners: this.svc.getOwners(false).pipe(catchError(() => of({ owners: [], totalParticipationPct: 0 }))),
      morosos: this.svc.getMorosidadReport().pipe(catchError(() => of([] as CondoOwner[]))),
      periods: this.svc.getPeriods().pipe(catchError(() => of([] as CondoExpensePeriod[]))),
      config: this.svc.getConfig().pipe(catchError(() => of(null))),
      adminExpenses: this.svc.getAdminExpenseSummary().pipe(catchError(() => of(null))),
    }).subscribe({
      next: ({ owners, morosos, periods, config, adminExpenses }) => {
        this.owners = owners.owners;
        this.morosos = morosos;
        this.periods = periods;
        this.config = config;
        this.adminExpenseSummary = adminExpenses;
        this.loading = false;
      },
      error: () => {
        this.hasError = true;
        this.loading = false;
      },
    });
  }

  get activeOwners(): CondoOwner[] {
    return this.owners.filter(o => o.isActive);
  }

  get moduleLabel(): string {
    return terminologyFromConfig(this.config).moduleLabel;
  }

  get totalMora(): number {
    return this.morosos.reduce((sum, owner) => sum + this.toNumber(owner.moraAmount), 0);
  }

  get latestPeriod(): CondoExpensePeriod | null {
    return [...this.periods]
      .sort((a, b) => (b.year - a.year) || (b.month - a.month))
      [0] ?? null;
  }

  get openPeriodsCount(): number {
    return this.periods.filter(p => p.status !== 'CLOSED').length;
  }

  get latestCollectionPct(): number {
    if (this.latestBilled <= 0) return 0;
    return Math.min(100, Math.round((this.latestCollected / this.latestBilled) * 100));
  }

  get latestBilled(): number {
    const period = this.latestPeriod;
    if (!period) return 0;
    if (period.billing_mode === 'FIXED_FEE') return this.toNumber(period.fixed_fee_total);
    return this.toNumber(period.grand_total || period.total_expenses);
  }

  get latestCollected(): number {
    return this.toNumber(this.latestPeriod?.total_collected);
  }

  get latestPending(): number {
    return Math.max(this.latestBilled - this.latestCollected, 0);
  }

  get paidPaymentsLabel(): string {
    const period = this.latestPeriod;
    if (!period) return '0 / 0';
    return `${period.paid_count || 0} / ${period.total_payments || this.activeOwners.length}`;
  }

  get statusTitle(): string {
    if (!this.latestPeriod) return 'Sin períodos de cobro';
    if (this.latestCollectionPct < 60 || this.totalMora > 0) return 'Requiere atención';
    if (this.latestCollectionPct < 90 || this.openPeriodsCount > 0) return 'En seguimiento';
    return 'Operación al día';
  }

  get statusHint(): string {
    if (!this.latestPeriod) return 'Crea el primer período para empezar a medir cobranza y obligaciones.';
    if (this.totalMora > 0) return `${this.morosos.length} copropietarios mantienen saldos pendientes.`;
    if (this.openPeriodsCount > 0) return 'Hay períodos abiertos que conviene revisar o cerrar.';
    return 'La recaudación del último período se mantiene en buen estado.';
  }

  get statusSeverity(): TagSeverity {
    return this.statusTitle === 'Operación al día' ? 'success' :
           this.statusTitle === 'Sin períodos de cobro' ? 'secondary' :
           this.statusTitle === 'En seguimiento' ? 'warning' : 'danger';
  }

  get incomeTrendRows(): DashboardTrendPoint[] {
    return this.monthlyTrendRows(row => row.collected);
  }

  get overdueTrendRows(): DashboardTrendPoint[] {
    return this.monthlyTrendRows(row => Math.max(row.billed - row.collected, 0));
  }

  get collectionChartData() {
    const incomeRows = this.incomeTrendRows;
    const overdueRows = this.overdueTrendRows;
    return {
      labels: incomeRows.map(row => row.label),
      datasets: [
        {
          label: 'Ingresos',
          data: incomeRows.map(row => row.amount),
          borderColor: '#0f766e',
          backgroundColor: '#0f766e',
          pointBackgroundColor: '#0f766e',
          pointBorderColor: '#ffffff',
          fill: false,
          tension: .35,
        },
        {
          label: 'Cartera vencida',
          data: overdueRows.map(row => row.amount),
          borderColor: '#dc2626',
          backgroundColor: '#dc2626',
          pointBackgroundColor: '#dc2626',
          pointBorderColor: '#ffffff',
          fill: false,
          tension: .35,
        },
      ],
    };
  }

  get collectionChartOptions() {
    return {
      maintainAspectRatio: false,
      plugins: {
        legend: { display: true, labels: { color: '#475569', usePointStyle: true } },
        tooltip: {
          callbacks: {
            label: (context: { dataset?: { label?: string }; parsed?: { y?: number } }) =>
              `${context.dataset?.label || 'Valor'}: ${this.currency(context.parsed?.y || 0)}`,
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#64748b' } },
        y: { beginAtZero: true, grid: { color: '#e5e7eb' }, ticks: { color: '#64748b', callback: (value: string | number) => this.compactCurrency(Number(value)) } },
      },
    };
  }

  get incomeTotal(): number {
    return this.incomeTrendRows.reduce((sum, row) => sum + row.amount, 0);
  }

  get overdueTotal(): number {
    return this.overdueTrendRows.reduce((sum, row) => sum + row.amount, 0);
  }

  get latestIncomeTrend(): DashboardTrendPoint | null {
    return this.incomeTrendRows.at(-1) || null;
  }

  get latestOverdueTrend(): DashboardTrendPoint | null {
    return this.overdueTrendRows.at(-1) || null;
  }

  get incomeTrendLabel(): string {
    return this.trendLabel(this.latestIncomeTrend?.changePct);
  }

  get overdueTrendLabel(): string {
    return this.trendLabel(this.latestOverdueTrend?.changePct);
  }

  private trendLabel(change?: number | null): string {
    if (change === null || change === undefined) return 'Sin comparación previa';
    if (change > 0) return `Subió ${Math.abs(change).toFixed(1)}% vs mes anterior`;
    if (change < 0) return `Bajó ${Math.abs(change).toFixed(1)}% vs mes anterior`;
    return 'Se mantuvo igual vs mes anterior';
  }

  periodLabel(period: CondoExpensePeriod | null): string {
    if (!period) return 'Sin período';
    return `${MONTHS[period.month - 1] ?? period.month} ${period.year}`;
  }

  periodStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      DRAFT: 'Borrador',
      GENERATED: 'Generado',
      APPROVED: 'Aprobado',
      CLOSED: 'Cerrado',
    };
    return labels[status] ?? status;
  }

  periodStatusSeverity(status: string): TagSeverity {
    return status === 'CLOSED' ? 'success' :
           status === 'APPROVED' ? 'info' :
           status === 'GENERATED' ? 'warning' : 'secondary';
  }

  collectionSeverity(pct: number): TagSeverity {
    return pct >= 90 ? 'success' : pct >= 60 ? 'warning' : 'danger';
  }

  currency(value: number): string {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
    }).format(this.toNumber(value));
  }

  compactCurrency(value: number): string {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(this.toNumber(value));
  }

  private toNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  private monthlyTrendRows(amountSelector: (row: { billed: number; collected: number }) => number): DashboardTrendPoint[] {
    const monthly = new Map<string, { year: number; month: number; billed: number; collected: number }>();
    for (const period of this.periods) {
      const year = Number(period.year || 0);
      const month = Number(period.month || 0);
      if (!year || !month) continue;
      const key = `${year}-${String(month).padStart(2, '0')}`;
      const current = monthly.get(key) || { year, month, billed: 0, collected: 0 };
      current.billed += this.periodBilled(period);
      current.collected += this.toNumber(period.total_collected);
      monthly.set(key, current);
    }

    const rows = [...monthly.values()]
      .sort((first, second) => (first.year - second.year) || (first.month - second.month))
      .slice(-this.trendMonths)
      .map(row => ({ ...row, amount: Math.round(amountSelector(row) * 100) / 100 }));

    return rows.map((row, index) => {
      const previous = rows[index - 1];
      const changePct = previous && previous.amount > 0
        ? Math.round(((row.amount - previous.amount) / previous.amount) * 1000) / 10
        : previous && row.amount > 0 ? 100 : null;
      return {
        key: `${row.year}-${String(row.month).padStart(2, '0')}`,
        label: `${MONTHS[row.month - 1]?.slice(0, 3) || row.month} ${String(row.year).slice(-2)}`,
        amount: row.amount,
        changePct,
      };
    });
  }

  private periodBilled(period: CondoExpensePeriod): number {
    if (period.billing_mode === 'FIXED_FEE') return this.toNumber(period.fixed_fee_total);
    return this.toNumber(period.grand_total || period.total_expenses);
  }
}
