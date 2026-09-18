import { Routes } from '@angular/router';
import { anyPermissionGuard, permissionGuard } from '../../core/guards/auth.guard';

export const CONDOMINIUM_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('condo_dashboard.view')],
    loadComponent: () => import('./condo-dashboard/condo-dashboard.component').then(m => m.CondoDashboardComponent),
  },
  {
    path: 'owners',
    canActivate: [permissionGuard('condo_owners.view')],
    loadComponent: () => import('./condo-owners/condo-owners.component').then(m => m.CondoOwnersComponent),
  },
  {
    path: 'expenses',
    canActivate: [permissionGuard('condo_expenses.view')],
    loadComponent: () => import('./condo-expenses/condo-expenses.component').then(m => m.CondoExpensesComponent),
  },
  {
    path: 'admin-expenses',
    canActivate: [permissionGuard('condo_admin_expenses.view')],
    loadComponent: () => import('./condo-admin-expenses/condo-admin-expenses.component').then(m => m.CondoAdminExpensesComponent),
  },
  {
    path: 'periods',
    canActivate: [permissionGuard('condo_periods.view')],
    loadComponent: () => import('./condo-periods/condo-periods.component').then(m => m.CondoPeriodsComponent),
  },
  {
    path: 'periods/:id',
    canActivate: [permissionGuard('condo_period_detail.view')],
    loadComponent: () => import('./condo-period-detail/condo-period-detail.component').then(m => m.CondoPeriodDetailComponent),
  },
  {
    path: 'payment-requests',
    canActivate: [permissionGuard('condo_payments.register_payment')],
    loadComponent: () => import('./condo-payment-requests/condo-payment-requests.component').then(m => m.CondoPaymentRequestsComponent),
  },
  {
    path: 'morosidad',
    canActivate: [permissionGuard('condo_morosidad.view')],
    loadComponent: () => import('./condo-morosidad/condo-morosidad.component').then(m => m.CondoMorosidadComponent),
  },
  {
    path: 'convenios',
    canActivate: [permissionGuard('condo_agreements.view')],
    loadComponent: () => import('./condo-agreements/condo-agreements.component').then(m => m.CondoAgreementsComponent),
  },
  {
    path: 'configuracion-descuentos',
    canActivate: [anyPermissionGuard('condo_discount_configurations.view', 'condo_advance_payments.view')],
    loadComponent: () => import('./condo-advance-payments/condo-advance-payments.component').then(m => m.CondoAdvancePaymentsComponent),
  },
  {
    path: 'pagos-adelantados',
    pathMatch: 'full',
    redirectTo: 'configuracion-descuentos',
  },
  {
    path: 'resident-history',
    canActivate: [permissionGuard('condo_reports.view')],
    loadComponent: () => import('./condo-resident-history/condo-resident-history.component').then(m => m.CondoResidentHistoryComponent),
  },
  {
    path: 'config',
    canActivate: [permissionGuard('condo_config.view')],
    loadComponent: () => import('./condo-config/condo-config.component').then(m => m.CondoConfigComponent),
  },
  {
    path: 'funds',
    canActivate: [permissionGuard('condo_funds.view')],
    loadComponent: () => import('./condo-funds/condo-funds.component').then(m => m.CondoFundsComponent),
  },
  {
    path: 'provisions',
    canActivate: [permissionGuard('condo_provisions.view')],
    loadComponent: () => import('./condo-provisions/condo-provisions.component').then(m => m.CondoProvisionsComponent),
  },
  {
    path: 'reports',
    canActivate: [permissionGuard('condo_reports.view')],
    loadComponent: () => import('./condo-reports/condo-reports.component').then(m => m.CondoReportsComponent),
  },
];
