import { Routes } from '@angular/router';
import { permissionGuard } from '../../core/guards/auth.guard';

export const PAYROLL_ROUTES: Routes = [
  {
    path: '',
    canActivate: [permissionGuard('payroll.view')],
    loadComponent: () => import('./payroll-list/payroll-list.component').then(m => m.PayrollListComponent),
  },
  {
    path: ':id',
    canActivate: [permissionGuard('payroll.view')],
    loadComponent: () => import('./payroll-detail/payroll-detail.component').then(m => m.PayrollDetailComponent),
  },
];
